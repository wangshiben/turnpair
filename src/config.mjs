import fs from 'node:fs';

export function loadEnv(file = '.env') {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2];
  }
}

export function readConfig() {
  loadEnv();
  const env = process.env;
  for (const key of ['APP_TOKEN', 'MODEL_TOKEN', 'MESH_URL', 'MESH_USERNAME', 'MESH_PASSWORD']) {
    if (!env[key]) throw new Error(`Missing ${key}. Run npm run setup or configure .env.`);
  }
  if (env.APP_TOKEN === env.MODEL_TOKEN) throw new Error('Human and model tokens must differ.');
  const meshUrl = new URL(env.MESH_URL);
  if (!['http:', 'https:'].includes(meshUrl.protocol) || meshUrl.username || meshUrl.password || meshUrl.search || meshUrl.hash) {
    throw new Error('MESH_URL must be an HTTP(S) base URL without credentials, query, or fragment.');
  }
  if (!meshUrl.pathname.endsWith('/')) meshUrl.pathname += '/';
  const integer = (key, fallback, min, max) => {
    const value = Number(env[key] ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
    return value;
  };
  const ca = env.MESH_CA_FILE ? fs.readFileSync(env.MESH_CA_FILE) : undefined;
  const videoBackend = env.VIDEO_BACKEND || 'native';
  if (!['native', 'legacy'].includes(videoBackend)) throw new Error('VIDEO_BACKEND must be native or legacy');
  if (Boolean(env.TLS_CERT_FILE) !== Boolean(env.TLS_KEY_FILE)) {
    throw new Error('TLS_CERT_FILE and TLS_KEY_FILE must be configured together.');
  }
  const tls = env.TLS_CERT_FILE && env.TLS_KEY_FILE
    ? { cert: fs.readFileSync(env.TLS_CERT_FILE), key: fs.readFileSync(env.TLS_KEY_FILE) } : undefined;
  if (env.HTTPS_PORT && (!env.HTTPS_CERT_FILE || !env.HTTPS_KEY_FILE || Number(env.HTTPS_PORT) === Number(env.PORT || 3000))) {
    throw new Error('HTTPS_PORT needs HTTPS_CERT_FILE / HTTPS_KEY_FILE and must differ from PORT.');
  }
  return {
    host: env.HOST || '127.0.0.1', port: integer('PORT', 3000, 1, 65535),
    appToken: env.APP_TOKEN, modelToken: env.MODEL_TOKEN,
    loginSessionFile: env.LOGIN_SESSION_FILE || '.local/login-sessions.json',
    modelConfigFile: env.MODEL_CONFIG_FILE || '.local/model-config.json',
    previousCheckpointDomain: env.TURNPAIR_PREVIOUS_CHECKPOINT_DOMAIN || null,
    localDesktopNodeId: env.LOCAL_DESKTOP_NODE_ID || null,
    releaseDirectory: env.RELEASE_DIRECTORY || '.local/releases',
    videoBridgeFile: env.VIDEO_BRIDGE_FILE || '.local/video-bridge.json',
    videoBackend, nativeVideoFile: env.NATIVE_VIDEO_FILE || '.local/native-video.json',
    meshUrl, meshUsername: env.MESH_USERNAME, meshPassword: env.MESH_PASSWORD,
    ca, tls, streamFps: integer('STREAM_FPS', 5, 1, 60),
    httpsPort: env.HTTPS_PORT ? integer('HTTPS_PORT', 3443, 1, 65535) : null,
    httpsTls: env.HTTPS_PORT && env.HTTPS_CERT_FILE && env.HTTPS_KEY_FILE
      ? { cert: fs.readFileSync(env.HTTPS_CERT_FILE), key: fs.readFileSync(env.HTTPS_KEY_FILE) } : undefined,
    jpegQuality: integer('JPEG_QUALITY', 70, 10, 100),
    maxSessions: integer('MAX_SESSIONS', 4, 1, 100),
    maxFileBytes: integer('MAX_FILE_BYTES', 1073741824, 1, 1099511627776),
  };
}
