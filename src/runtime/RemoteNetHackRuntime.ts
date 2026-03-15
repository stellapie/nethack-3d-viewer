import type { RuntimeBridge, RuntimeEvent } from "./types";

export type RuntimeEventHandler = (event: RuntimeEvent) => void;

export interface RemoteRuntimeOptions {
  serverUrl: string;
  maxReconnectAttempts?: number;
}

export class RemoteNetHackRuntime implements RuntimeBridge {
  private ws: WebSocket | null = null;
  private readonly serverUrl: string;
  private readonly onEvent: RuntimeEventHandler;
  private startResolve: (() => void) | null = null;
  private startReject: ((reason?: unknown) => void) | null = null;
  private reconnectAttempts = 0;
  private readonly maxReconnectAttempts: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor(options: RemoteRuntimeOptions, onEvent: RuntimeEventHandler) {
    this.serverUrl = options.serverUrl;
    this.onEvent = onEvent;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 5;
  }

  start(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.startResolve = resolve;
      this.startReject = reject;
      this.connect();
    });
  }

  private connect(): void {
    if (this.destroyed) return;

    this.ws = new WebSocket(this.serverUrl);

    this.ws.onopen = () => {
      console.log("[RemoteRuntime] Connected to", this.serverUrl);
      this.reconnectAttempts = 0;
    };

    this.ws.onmessage = (event: MessageEvent) => {
      try {
        const envelope = JSON.parse(event.data as string);
        this.handleServerMessage(envelope);
      } catch (err) {
        console.error("[RemoteRuntime] Failed to parse message:", err);
      }
    };

    this.ws.onerror = () => {
      console.error("[RemoteRuntime] WebSocket error");
      if (this.startReject) {
        this.startReject(new Error("WebSocket connection failed"));
        this.startResolve = null;
        this.startReject = null;
      }
    };

    this.ws.onclose = () => {
      console.warn("[RemoteRuntime] Connection closed");
      if (!this.destroyed) {
        this.attemptReconnect();
      }
    };
  }

  private handleServerMessage(envelope: Record<string, unknown>): void {
    switch (envelope.type) {
      case "runtime_ready":
        if (this.startResolve) {
          this.startResolve();
          this.startResolve = null;
          this.startReject = null;
        }
        break;
      case "runtime_error":
        if (this.startReject) {
          this.startReject(new Error(envelope.error as string));
          this.startResolve = null;
          this.startReject = null;
        } else {
          this.onEvent({ type: "runtime_error", error: envelope.error });
        }
        break;
      case "runtime_event":
        this.onEvent(envelope.event as RuntimeEvent);
        break;
      case "runtime_event_batch":
        if (Array.isArray(envelope.events)) {
          for (const ev of envelope.events) {
            this.onEvent(ev as RuntimeEvent);
          }
        }
        break;
      default:
        console.warn("[RemoteRuntime] Unknown message type:", envelope.type);
    }
  }

  sendInput(input: string, options?: { delayMs?: number }): void {
    const delayMs = Number(options?.delayMs);
    if (Number.isFinite(delayMs) && delayMs > 0) {
      setTimeout(() => this.sendCommand({ type: "send_input", input }), delayMs);
    } else {
      this.sendCommand({ type: "send_input", input });
    }
  }

  sendInputSequence(inputs: string[], options?: { delayMs?: number }): void {
    const delayMs = Number(options?.delayMs);
    if (Number.isFinite(delayMs) && delayMs > 0) {
      setTimeout(() => this.sendCommand({ type: "send_input_sequence", inputs }), delayMs);
    } else {
      this.sendCommand({ type: "send_input_sequence", inputs });
    }
  }

  sendMouseInput(x: number, y: number, button: number): void {
    this.sendCommand({ type: "send_mouse_input", x, y, button });
  }

  requestTileUpdate(x: number, y: number): void {
    this.sendCommand({ type: "request_tile_update", x, y });
  }

  requestAreaUpdate(centerX: number, centerY: number, radius: number): void {
    this.sendCommand({ type: "request_area_update", centerX, centerY, radius });
  }

  requestRuntimeGlobalsSnapshot(): void {
    this.sendCommand({ type: "request_runtime_globals_snapshot" });
  }

  setLoggingEnabled(enabled: boolean): void {
    this.sendCommand({ type: "set_logging", enabled });
  }

  private sendCommand(command: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(command));
    }
  }

  private attemptReconnect(): void {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.onEvent({
        type: "runtime_terminated",
        reason: "Maximum reconnection attempts exceeded",
        exitCode: 1,
      });
      return;
    }
    this.reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);
    console.log(`[RemoteRuntime] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  destroy(): void {
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
  }
}
