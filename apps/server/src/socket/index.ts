// ============================================================
// SecureAssess — Socket.IO Server Initializer
// ============================================================

import { Server as SocketIOServer } from "socket.io";
import type { Server as HttpServer } from "http";
import { SOCKET_NAMESPACES } from "@secureassess/shared";
import { logger } from "../utils/logger";
import { registerMainNamespace, startRealtimeTicker } from "./namespaces/main";
import { registerCCTVNamespace } from "./namespaces/cctv";
import { registerProjectorNamespace } from "./namespaces/projector";

export let io: SocketIOServer;

/** Hold a module-level reference so HTTP routes can broadcast as well. */
let _sharedIO: SocketIOServer | null = null;

function setSharedIO(instance: SocketIOServer): void {
  _sharedIO = instance;
}

/** Get the live Socket.IO server (null before init). */
export function getIO(): SocketIOServer | null {
  return _sharedIO;
}

export function initSocketServer(httpServer: HttpServer): SocketIOServer {
  io = new SocketIOServer(httpServer, {
    cors: {
      origin: (origin, callback) => {
        // LAN + Electron origins only
        if (
          !origin ||
          origin.startsWith("http://192.168.") ||
          origin.startsWith("http://10.") ||
          origin.startsWith("http://172.") ||
          origin.startsWith("http://localhost") ||
          origin === "null"
        ) {
          callback(null, true);
        } else {
          callback(new Error("Socket.IO CORS: origin not allowed"));
        }
      },
      methods: ["GET", "POST"],
      credentials: true,
    },
    maxHttpBufferSize: 10 * 1024 * 1024, // 10 MB (for CCTV frames)
    pingInterval: 10_000,
    pingTimeout: 30_000,
    // Serve the browser client from this server so GET /test works on a LAN
    // with no internet access (no CDN dependency).
    serveClient: true,
    path: "/socket.io",
  });

  // Register namespaces
  const mainNsp = io.of(SOCKET_NAMESPACES.MAIN);
  registerMainNamespace(mainNsp);
  registerCCTVNamespace(io.of(SOCKET_NAMESPACES.CCTV));
  registerProjectorNamespace(io.of(SOCKET_NAMESPACES.PROJECTOR));

  // Kick off the 4s realtime ticker that keeps teacher dashboards live
  startRealtimeTicker(mainNsp);

  // Expose the io instance for HTTP routes that need to broadcast
  setSharedIO(io);

  logger.info("Socket.IO server initialized");
  logger.info(`  Namespace: ${SOCKET_NAMESPACES.MAIN}       (teacher + student)`);
  logger.info(`  Namespace: ${SOCKET_NAMESPACES.CCTV}    (Python CCTV service)`);
  logger.info(`  Namespace: ${SOCKET_NAMESPACES.PROJECTOR} (projector mode)`);

  return io;
}
