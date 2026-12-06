import { readConfig } from './config.mjs';
import { createGateway } from './server.mjs';
import { log } from './logging.mjs';

process.on('uncaughtExceptionMonitor', error => log('gateway_crash', { error: error.name, message: error.message }));
const config = readConfig();
const app = createGateway(config);
app.server.listen(config.port, config.host, () => {
  console.log(`Shared desktop: ${config.tls ? 'https' : 'http'}://${config.host}:${config.port}`);
  log('gateway_started', { host: config.host, port: config.port, node: process.version, loginPersistence: Boolean(config.loginSessionFile), targetCaptureFps: config.streamFps, jpegQuality: config.jpegQuality });
});
app.server.on('error', error => { console.error(error.message); process.exitCode = 1; });
if (app.httpsServer) {
  app.httpsServer.listen(config.httpsPort, config.host, () => console.log(`Shared desktop HTTPS: https://${config.host}:${config.httpsPort}`));
  app.httpsServer.on('error', error => { console.error(error.message); process.exitCode = 1; });
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { log('gateway_stopping', { signal }); await app.close(); process.exit(0); });
