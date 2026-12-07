import { startServer } from './serverRuntime.js';

interface ParentPortLike {
  on: (event: string, listener: (msg: any) => void) => void;
  postMessage: (msg: any) => void;
}

async function bootstrap() {
  let running: Awaited<ReturnType<typeof startServer>>;
  try {
    running = await startServer();
    if (process.env.HYBRID_LOCAL_MODE === 'true') {
      const readyPayload = { type: 'ready', port: running.port, host: running.host };
      try {
        (process as unknown as { parentPort?: ParentPortLike }).parentPort?.postMessage(readyPayload);
      } catch {
        // ignore
      }
      console.log(`KILIFI_POS_READY:${JSON.stringify({ port: running.port, host: running.host })}`);
    }
  } catch (err) {
    console.error('Database startup migration/seed error:', err);
    process.exit(1);
  }

  const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
  let shuttingDown = false;

  const notifyShutdownComplete = () => {
    try {
      parentPort?.postMessage({ type: 'shutdown-complete' });
    } catch {
      // ignore
    }
    try {
      if (typeof process.send === 'function') {
        process.send({ type: 'shutdown-complete' });
      }
    } catch {
      // ignore
    }
  };

  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);

    const forceTimer = setTimeout(() => {
      console.error('Forced shutdown after timeout.');
      process.exit(1);
    }, 8000);
    forceTimer.unref();

    running
      .close()
      .catch((err) => console.error('Error closing server during shutdown:', err))
      .finally(() => {
        clearTimeout(forceTimer);
        notifyShutdownComplete();
        process.exit(0);
      });
  };

  if (parentPort) {
    parentPort.on('message', (event: any) => {
      const payload = event?.data ?? event;
      if (payload?.type === 'shutdown') {
        shutdown('ELECTRON_IPC_SHUTDOWN');
      }
    });
  }

  process.on('message', (msg: any) => {
    if (msg?.type === 'shutdown') {
      shutdown('NODE_IPC_SHUTDOWN');
    }
  });

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled Promise Rejection:', reason);
    shutdown('unhandledRejection');
  });
  process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
    shutdown('uncaughtException');
  });
}

bootstrap();
