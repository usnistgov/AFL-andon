const { Client } = require('ssh2');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const { isIP } = require('node:net');
const { createLogger } = require('./logger');
const { loadTiledProfile, getTiledConnection, isTiledProxy } = require('./tiled/profile');
const { isExistingTiled, existingTiledError } = require('./tiled/mode');
const { appendAflTiledConfig, updateAflTiledConfig } = require('./aflGlobalConfig');
const { getSshAuthentication, getSshCredentialId } = require('./sshAuthentication');
const TiledTunnel = require('./tiledTunnel');
const { ensureLauncherConfig } = require('./configBootstrap');
const { workerSource, STOP_TIMEOUT_MS, parseStopResult, runLocalStop } = require('./serverStop');

const log = createLogger('ssh');
const ANDON_CONFIG_FILENAME = 'andon.config.json';
const SUDO_PROMPT = '__AFL_ANDON_SUDO_PASSWORD__';
const COMPOSE_ALREADY_RUNNING = '__AFL_ANDON_ALREADY_RUNNING__';
const COMPOSE_PROJECT_MISSING = '__AFL_ANDON_PROJECT_MISSING__';
const COMPOSE_SERVICE_MISSING = '__AFL_ANDON_SERVICE_MISSING__';

// Common SSH key filenames in order of preference (modern/secure first)
// Based on OpenSSH default identity file search order
const SSH_KEY_CANDIDATES = [
  'id_ed25519',      // Ed25519 - modern, recommended
  'id_ecdsa',        // ECDSA
  'id_ecdsa_sk',     // ECDSA with FIDO/U2F security key
  'id_ed25519_sk',   // Ed25519 with FIDO/U2F security key
  'id_rsa',          // RSA - traditional, widely supported
  'id_dsa',          // DSA - deprecated but may still exist
];

const sleep = (milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds));

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

function isLocalHost(host) {
  const normalized = String(host || '').trim().toLowerCase();
  return normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]';
}

// `screen -ls` retains exited sessions until `screen -wipe` is run. Keep
// those entries separate so a stale record is never reported as a live server.
function parseScreenSessions(output) {
  const sessions = [];
  for (const line of output.split('\n')) {
    const match = line.match(/\d+\.([^\s\t]+)/);
    if (!match || !match[1]) continue;

    let state = 'unknown';
    if (/\(Dead/i.test(line)) state = 'dead';
    else if (/\(Detached\)/i.test(line)) state = 'detached';
    else if (/\(Attached\)/i.test(line)) state = 'attached';
    sessions.push({ name: match[1], state, line: line.trim() });
  }
  return sessions;
}

class SSHOperations {
  constructor(configPath, sshKeyPath, options = {}) {
    this.config = {};
    this.sshKeyPath = sshKeyPath;
    this.sshKey = null;
    this.sshKeys = [];
    this.preferredSSHKeyPaths = {};
    // Passwords are intentionally process-local and are never serialized.
    this.sessionPasswords = new Map();
    this.createSSHClient = options.clientFactory || (() => new Client());
    const aflHome = process.env.AFL_HOME?.trim() || path.join(os.homedir(), '.afl');
    this.aflGlobalConfigPath = options.aflGlobalConfigPath || path.join(aflHome, 'config.json');
    this.configPath = configPath;
    this.screenSessionCache = {}; // Cache for screen sessions by SSH account and endpoint
    this.hostOsCache = {}; // Cache for remote OS detection (darwin vs linux)
    this.tiledConfigUpdates = new Map();
    this.tiledTunnels = new Map();
    this.tiledTunnelSources = new Map();
    this.localStop = options.localStop || runLocalStop;
    this.stoppedServers = new Set();
    this.stopVersions = new Map();
    this.activeTiledServerName = null;
    this.activeTiledConnection = null;
    log.debug(`SSHOperations created with configPath=${configPath}, sshKeyPath=${sshKeyPath}`);
  }

  async initialize() {
    log.info('Initializing SSHOperations');
    await this.loadConfig();
    await this.loadSSHKey();
    log.info('SSHOperations initialization complete');
  }

  getServerEntries() {
    return Object.entries(this.config).filter(([name, server]) =>
      name !== 'configs_locations' && server && typeof server === 'object' && !Array.isArray(server)
    );
  }

  async loadConfig() {
    log.debug(`Loading config from ${this.configPath}`);
    try {
      this.config = await ensureLauncherConfig(this.configPath);
      const serverCount = this.getServerEntries().length;
      log.info(`Loaded config with ${serverCount} servers from ${this.configPath}`);
      
      // Set default values if not specified
      this.getServerEntries().forEach(([serverName, server]) => {
        if (!server.httpPort && server.server_type !== 'tiled') {
          server.httpPort = 5000;
          log.debug(`${serverName}: Using default httpPort 5000`);
        }
        if (!server.shell) {
          server.shell = 'bash';
          log.debug(`${serverName}: Using default shell 'bash'`);
        }
        if (!('active' in server)) {
          server.active = true;
        }
        if (!('device' in server)) {
          server.device = false;
        }
        if (!server.username) {
          log.warn(`${serverName}: Username not specified, using current user`);
          server.username = os.userInfo().username;
        }
      });

      for (const [serverName, server] of this.getServerEntries()) {
        if (server.server_type !== 'tiled' || !server.config_file_location) continue;
        try {
          const profile = await loadTiledProfile(server.config_file_location, { loadApiKey: false });
          server.external_service = profile.mode === 'external';
          server.tiled_management = profile.management;
          if (profile.mode === 'proxy') {
            server.tiled_catalog_path = profile.catalogPath || server.tiled_catalog_path;
            log.info(`${serverName}: Loaded AFL proxy profile for ${profile.uri}`);
          }
          if (server.external_service) {
            server.tiled_profile_uri = profile.uri;
            server.tiled_catalog_path = profile.catalogPath || server.tiled_catalog_path;
            if (profile.management.type === 'docker_compose') {
              server.host = profile.management.host;
              server.username = profile.management.username;
              const endpoint = new URL(profile.uri);
              server.httpPort = Number(endpoint.port) || (endpoint.protocol === 'https:' ? 443 : 80);
            }
            log.info(`${serverName}: Loaded ${profile.management.type} Tiled profile ${server.config_file_location}`);
          } else {
            delete server.tiled_profile_uri;
          }
          Object.assign(server, getTiledConnection(server, profile));
        } catch (error) {
          log.warn(`${serverName}: Could not inspect Tiled profile: ${error.message}`);
        }
      }
    } catch (error) {
      log.error(`Failed to load config from ${this.configPath}:`, error.message);
      throw error;
    }
  }

  async saveConfig() {
    log.debug(`Saving config to ${this.configPath}`);
    try {
      // A local file is uploaded; server_script is only a server-side command.
      // Empty fields from the editor clear old selections before serialization.
      for (const [, server] of this.getServerEntries()) {
        if (server.script_file_location || !server.server_script) delete server.server_script;
        if (!server.script_file_location) delete server.script_file_location;
      }
      await fs.writeFile(this.configPath, JSON.stringify(this.config, null, 2));
      log.info(`Config saved successfully to ${this.configPath}`);
    } catch (error) {
      log.error(`Failed to save config to ${this.configPath}:`, error.message);
      throw error;
    }
  }

  async prepareTiledServer(server) {
    if (server.server_type !== 'tiled') return;
    if (server.tiled_mode !== undefined && !['managed', 'existing'].includes(server.tiled_mode)) {
      throw new Error('Invalid Tiled service mode.');
    }
    if (!server.config_file_location) throw new Error('Tiled requires a config file location.');
    const profile = await loadTiledProfile(server.config_file_location, { loadApiKey: false });
    server.external_service = profile.mode === 'external';
    server.tiled_management = profile.management;
    if (profile.mode === 'external') server.tiled_profile_uri = profile.uri;
    else delete server.tiled_profile_uri;
    if (profile.management.type === 'docker_compose') {
      server.host = profile.management.host;
      server.username = profile.management.username;
    }
    Object.assign(server, getTiledConnection(server, profile));
  }

  async loadSSHKey({ quiet = false } = {}) {
    log.debug('Loading SSH key');
    const sshDir = path.join(os.homedir(), '.ssh');
    const candidatePaths = [];

    // First, try the explicitly configured path.
    if (this.sshKeyPath) {
      candidatePaths.push(this.sshKeyPath);
    }

    // Then search common key locations, skipping duplicates.
    for (const keyName of SSH_KEY_CANDIDATES) {
      const keyPath = path.join(sshDir, keyName);
      if (candidatePaths.includes(keyPath)) {
        continue;
      }
      candidatePaths.push(keyPath);
    }

    log.debug(`Searching for SSH keys in ${sshDir}`);

    this.sshKeys = [];
    for (const keyPath of candidatePaths) {
      try {
        const key = await fs.readFile(keyPath);
        this.sshKeys.push({ path: keyPath, key });
        if (!quiet) log.info(`Loaded SSH key from: ${keyPath}`);
      } catch (error) {
        log.debug(`Could not load SSH key from ${keyPath}: ${error.message}`);
      }
    }

    if (this.sshKeys.length > 0) {
      this.sshKey = this.sshKeys[0].key;
      this.sshKeyPath = this.sshKeys[0].path;
      if (!quiet) log.info(`Loaded ${this.sshKeys.length} SSH key(s); defaulting to ${this.sshKeyPath}`);
      return;
    }

    this.sshKey = null;
    const triedPaths = candidatePaths.filter(Boolean);
    if (!quiet) log.info('No SSH key found; password launchers can authenticate with a session password.');
    log.debug(`SSH key paths tried: ${triedPaths.join(', ')}`);
  }

  getAvailableSSHKeys(host = null) {
    if (Array.isArray(this.sshKeys) && this.sshKeys.length > 0) {
      const preferredPath = host ? this.preferredSSHKeyPaths[host] : null;
      if (!preferredPath) {
        return this.sshKeys;
      }

      const preferredKey = this.sshKeys.find((entry) => entry.path === preferredPath);
      if (!preferredKey) {
        return this.sshKeys;
      }

      return [
        preferredKey,
        ...this.sshKeys.filter((entry) => entry.path !== preferredPath)
      ];
    }
    if (this.sshKey) {
      return [{ path: this.sshKeyPath, key: this.sshKey }];
    }
    return [];
  }

  setPreferredSSHKey(host, authKey) {
    if (!authKey || !authKey.path) {
      return;
    }

    this.preferredSSHKeyPaths[host] = authKey.path;
    this.sshKey = authKey.key;
    this.sshKeyPath = authKey.path;

    if (Array.isArray(this.sshKeys) && this.sshKeys.length > 0) {
      this.sshKeys = [
        authKey,
        ...this.sshKeys.filter((entry) => entry.path !== authKey.path)
      ];
    }
  }

  isAuthenticationError(error) {
    if (!error) {
      return false;
    }
    return error.level === 'client-authentication' ||
      /authentication methods failed|all configured authentication methods failed|permission denied/i.test(error.message || '');
  }

  getCredentialId(serverName) {
    return getSshCredentialId(this.config[serverName]);
  }

  setSessionPassword(serverName, password) {
    const credentialId = this.getCredentialId(serverName);
    if (!credentialId) throw new Error(`Server not found: ${serverName}`);
    if (typeof password !== 'string' || !password) throw new Error('SSH password is required.');
    this.sessionPasswords.set(credentialId, password);
  }

  hasSessionPassword(serverName) {
    const credentialId = this.getCredentialId(serverName);
    return Boolean(credentialId && this.sessionPasswords.get(credentialId));
  }

  getSessionPassword(serverName) {
    return this.sessionPasswords.get(this.getCredentialId(serverName)) || '';
  }

  clearSessionPassword(serverName) {
    const credentialId = this.getCredentialId(serverName);
    if (credentialId) this.sessionPasswords.delete(credentialId);
  }

  connectWithPassword(serverName, serverConfig, password, timeout = 0, extraOptions = {}) {
    return new Promise((resolve, reject) => {
      const conn = this.createSSHClient();
      let timer;
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(value);
      };

      conn
        .on('ready', () => finish(resolve, conn))
        .on('keyboard-interactive', (_name, _instructions, _language, prompts, reply) => {
          // Synology DSM commonly exposes password login through SSH's
          // keyboard-interactive method. OpenSSH handles this automatically,
          // while ssh2 requires the client to answer the prompts explicitly.
          log.debug(`${serverName}: Answering ${prompts.length} keyboard-interactive SSH prompt(s)`);
          reply(prompts.map(() => password));
        })
        .on('error', error => {
          try { conn.end(); } catch (_) { /* Connection already closed. */ }
          finish(reject, error);
        });
      conn.connect({
        host: serverConfig.host,
        port: serverConfig.sshPort || 22,
        username: serverConfig.username,
        password,
        tryKeyboard: true,
        ...extraOptions
      });
      if (timeout > 0) {
        timer = setTimeout(() => {
          const error = new Error(`SSH connection timed out after ${timeout}ms`);
          error.code = 'ETIMEDOUT';
          conn.destroy();
          finish(reject, error);
        }, timeout);
      }
    });
  }

  connectWithKey(serverName, serverConfig, authKey, timeout = 0, extraOptions = {}) {
    return new Promise((resolve, reject) => {
      const conn = this.createSSHClient();
      let timer;
      let settled = false;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      const finish = (fn, value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        fn(value);
      };

      conn.on('ready', () => {
        log.debug(`${serverName}: Authenticated with SSH key ${authKey.path}`);
        finish(resolve, conn);
      }).on('error', (error) => {
        error.sshKeyPath = authKey.path;
        try {
          conn.end();
        } catch (_) {
          // Ignore cleanup errors while switching to the next key.
        }
        finish(reject, error);
      });

      log.debug(`${serverName}: Trying SSH key ${authKey.path}`);
      conn.connect({
        host: serverConfig.host,
        port: serverConfig.sshPort || 22,
        username: serverConfig.username,
        privateKey: authKey.key,
        ...extraOptions
      });

      if (timeout > 0) {
        timer = setTimeout(() => {
          const timeoutError = new Error(`SSH connection timed out after ${timeout}ms`);
          timeoutError.code = 'ETIMEDOUT';
          timeoutError.sshKeyPath = authKey.path;
          conn.destroy();
          finish(reject, timeoutError);
        }, timeout);
      }
    });
  }

  async connectWithAvailableKeys(serverName, timeout = 0, extraOptions = {}) {
    if (isExistingTiled(this.config[serverName])) throw new Error(existingTiledError);
    const serverConfig = this.config[serverName];
    if (!serverConfig) {
      throw new Error(`Server not found: ${serverName}`);
    }

    const credentialId = this.getCredentialId(serverName);
    const passwordRequired = getSshAuthentication(serverConfig) === 'password';
    const password = passwordRequired ? this.sessionPasswords.get(credentialId) : '';
    if (password) {
      try {
        const conn = await this.connectWithPassword(serverName, serverConfig, password, timeout, extraOptions);
        return { conn, authentication: 'password' };
      } catch (error) {
        if (!this.isAuthenticationError(error)) throw error;
        this.sessionPasswords.delete(credentialId);
        const authenticationError = new Error(`SSH password authentication failed for ${credentialId}.`);
        authenticationError.code = 'SSH_AUTHENTICATION_REQUIRED';
        throw authenticationError;
      }
    }

    if (passwordRequired) {
      const authenticationError = new Error(`SSH password required for ${credentialId}.`);
      authenticationError.code = 'SSH_AUTHENTICATION_REQUIRED';
      throw authenticationError;
    }

    const authKeys = this.getAvailableSSHKeys(serverConfig.host);
    if (authKeys.length === 0) throw new Error('No SSH key or session password is available');

    let lastError = null;
    for (const authKey of authKeys) {
      try {
        const conn = await this.connectWithKey(serverName, serverConfig, authKey, timeout, extraOptions);
        this.setPreferredSSHKey(serverConfig.host, authKey);
        return { conn, keyPath: authKey.path };
      } catch (error) {
        lastError = error;
        if (!this.isAuthenticationError(error)) {
          throw error;
        }
        log.debug(`${serverName}: Authentication failed with SSH key ${authKey.path}`);
      }
    }

    throw lastError || new Error('All configured authentication methods failed');
  }

  setConfigPath(newPath) {
    log.debug(`Setting config path to ${newPath}`);
    this.configPath = newPath;
  }

  setSshKeyPath(newPath) {
    log.debug(`Setting SSH key path to ${newPath}`);
    this.sshKeyPath = newPath;
  }

  addServer(serverName, serverConfig) {
    log.info(`Adding server: ${serverName}`);
    log.debug(`Server config:`, serverConfig);
    this.config[serverName] = serverConfig;
  }

  removeServer(serverName) {
    log.info(`Removing server: ${serverName}`);
    this.releaseTiledTunnels(serverName);
    this.clearActiveTiledConnection(serverName);
    delete this.config[serverName];
  }

  updateServer(serverName, serverConfig) {
    log.info(`Updating server: ${serverName}`);
    log.debug(`New config:`, serverConfig);
    if (getSshCredentialId({ ...this.config[serverName], ...serverConfig }) !== this.getCredentialId(serverName)) {
      this.releaseTiledTunnels(serverName);
    }
    this.config[serverName] = { ...this.config[serverName], ...serverConfig };
    if (this.config[serverName].server_type !== 'tiled') delete this.config[serverName].tiled_mode;
  }

  toggleServerActive(serverName) {
    if (this.config[serverName]) {
      const newState = !this.config[serverName].active;
      this.config[serverName].active = newState;
      log.info(`Server ${serverName} active state changed to ${newState}`);
    } else {
      log.warn(`Cannot toggle active state: server ${serverName} not found`);
    }
  }

  async executeCommand(serverName, command, timeout = 0, options = {}) {
    const serverConfig = this.config[serverName];
    if (!serverConfig) {
      log.error(`No config found for server: ${serverName}`);
      return { success: false, sshDown: true };
    }

    const passwordRequired = getSshAuthentication(serverConfig) === 'password';
    if (passwordRequired ? !this.hasSessionPassword(serverName) : this.getAvailableSSHKeys().length === 0) {
      if (!options.quiet) log.error(`No SSH credential available for ${serverName}`);
      return {
        success: false,
        sshDown: !passwordRequired,
        authenticationRequired: passwordRequired,
        error: passwordRequired ? 'SSH password required' : 'No SSH credential available'
      };
    }

    log.debug(`${serverName} -> ${serverConfig.host}: Executing command: ${command}`);

    let conn;
    try {
      ({ conn } = await this.connectWithAvailableKeys(serverName, timeout));
    } catch (error) {
      if (!options.quiet) log.error(`${serverName}: SSH connection error:`, error.message);
      if (error.level) {
        log.debug(`${serverName}: Error level: ${error.level}`);
      }
      return {
        success: false,
        sshDown: error.code !== 'SSH_AUTHENTICATION_REQUIRED',
        authenticationRequired: error.code === 'SSH_AUTHENTICATION_REQUIRED',
        error: error.message
      };
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        conn.removeListener('close', onClose);
        conn.removeListener('error', onError);
        conn.end();
        resolve(result);
      };
      const onClose = () => finish({ success: false, sshDown: true,
        error: 'SSH disconnected before the command completed.' });
      const onError = error => finish({ success: false, sshDown: true, error: error.message });
      conn.once('close', onClose);
      conn.once('error', onError);
      if (timeout > 0) {
        timer = setTimeout(() => {
          finish({ success: false, sshDown: true, error: `SSH command timed out after ${timeout}ms.` });
          conn.destroy();
        }, timeout);
      }
      const onExec = (err, stream) => {
        if (settled) {
          stream?.close();
          return;
        }
        if (err) {
          if (!options.quiet) log.error(`${serverName}: Command execution failed:`, err.message);
          finish({ success: false, sshDown: true, error: err.message });
          return;
        }

        if (options.stdin) stream.end(options.stdin);

        let output = '';
        stream.on('close', (code, signal) => {
          log.debug(`${serverName}: Command finished with code=${code}, signal=${signal}`);
          // Don't warn for screen -ls returning code 1 (means "no screens found" - expected)
          const isScreenLsNoScreens = command === 'screen -ls' && code === 1;
          if (code !== 0 && code !== null && !isScreenLsNoScreens && !options.quiet) {
            log.warn(`${serverName}: Command exited with non-zero code ${code}`);
          }
          finish({ success: true, output, code, signal });
          log.debug(`${serverName}: Output length: ${output.length} bytes`);
        }).on('error', onError).on('data', (data) => {
          output += data;
        }).stderr.on('data', (data) => {
          output += data;
          log.debug(`${serverName}: stderr: ${data.toString().trim()}`);
        });
      };
      try {
        if (options.isCanceled?.()) {
          finish({ success: false, canceled: true, error: 'Server launch was canceled by Stop.' });
          return;
        }
        if (options.pty) conn.exec(command, { pty: true }, onExec);
        else conn.exec(command, onExec);
      } catch (error) {
        finish({ success: false, error: error.message });
      }
    });
  }

  // Detect remote OS (returns 'darwin' for macOS, 'linux' for Linux, etc.)
  async getRemoteOs(serverName) {
    const serverConfig = this.config[serverName];
    if (!serverConfig) return null;
    
    const host = serverConfig.host;
    
    // Check cache first
    if (this.hostOsCache[host]) {
      log.debug(`${serverName}: Using cached OS for ${host}: ${this.hostOsCache[host]}`);
      return this.hostOsCache[host];
    }
    
    // Detect OS using uname
    const result = await this.executeCommand(serverName, 'uname -s', 5000);
    if (result.success && result.output) {
      const osName = result.output.trim().toLowerCase();
      this.hostOsCache[host] = osName;
      log.info(`${serverName}: Detected remote OS for ${host}: ${osName}`);
      return osName;
    }
    
    log.warn(`${serverName}: Could not detect remote OS, assuming linux`);
    return 'linux';
  }

  // Get the home directory path for a host based on its OS
  async getRemoteHomePath(host, username, serverName = null) {
    // Use the launcher's account when multiple users share a host.
    serverName ||= Object.keys(this.config).find(name =>
      this.config[name].host === host && this.config[name].username === username
    );
    
    if (!serverName) {
      // Default to Linux path if we can't detect
      log.warn(`Cannot detect OS for ${host}, defaulting to Linux home path`);
      return `/home/${username}`;
    }
    
    const remoteOs = await this.getRemoteOs(serverName);
    const homePath = remoteOs === 'darwin' ? `/Users/${username}` : `/home/${username}`;
    log.debug(`Home path for ${username}@${host} (${remoteOs}): ${homePath}`);
    return homePath;
  }

  getStatusUrl(serverName) {
    const serverConfig = this.config[serverName];
    return serverConfig.status_url ||
      `http://${serverConfig.host}:${serverConfig.httpPort}/queue_state`;
  }

  getTiledApiBaseUrl(serverName, profile) {
    const serverConfig = this.config[serverName];
    if (!serverConfig) throw new Error(`Server not found: ${serverName}`);

    // Native Tiled service profiles intentionally have no `uri`. The
    // webview URL is only for people and may contain /ui/browse plus an API
    // key, so it must never be handed to AFL drivers as their API endpoint.
    const endpoint = profile?.uri ||
      `http://${serverConfig.host}:${serverConfig.httpPort || 8000}/`;
    return new URL('/', endpoint).toString();
  }

  async probeServerHealth(serverName) {
    const serverConfig = this.config[serverName];
    if (serverConfig?.server_type === 'tiled') {
      let timer;
      let url;
      try {
        const profile = await loadTiledProfile(serverConfig.config_file_location);
        const baseUrl = this.getTiledApiBaseUrl(serverName, profile.mode === 'proxy' ? null : profile);
        url = new URL('api/v1/metadata/', baseUrl).toString();
        const controller = new AbortController();
        timer = setTimeout(() => controller.abort(), 3000);
        const response = await fetch(url, {
          headers: {
            Accept: 'application/vnd.api+json, application/json',
            ...(profile.apiKey ? { Authorization: `Apikey ${profile.apiKey}` } : {})
          },
          redirect: 'error', signal: controller.signal
        });
        await response.body?.cancel();
        return response.ok
          ? { ok: true, url, statusCode: response.status }
          : { ok: false, url, statusCode: response.status, reason: `HTTP ${response.status}${[401, 403].includes(response.status) ? ' — check the Tiled API key and its permissions in the profile' : ''}` };
      } catch (error) {
        return { ok: false, url: url || serverConfig.tiled_profile_uri || serverConfig.webview_url, reason: error.message };
      } finally {
        clearTimeout(timer);
      }
    }

    const url = this.getStatusUrl(serverName);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      await response.body?.cancel();
      return response.ok
        ? { ok: true, url, statusCode: response.status }
        : { ok: false, url, statusCode: response.status, reason: `HTTP ${response.status}` };
    } catch (error) {
      return { ok: false, url, reason: error.message };
    } finally {
      clearTimeout(timer);
    }
  }

  async waitForServerHealth(serverName, attempts = 20, intervalMs = 1000) {
    let lastResult;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      lastResult = await this.probeServerHealth(serverName);
      if (lastResult.ok) return lastResult;
      if (attempt < attempts - 1) await sleep(intervalMs);
    }
    return lastResult;
  }

  async activateTiledForSession(serverName) {
    const serverConfig = this.config[serverName];
    if (serverConfig?.server_type !== 'tiled') return null;
    const version = this.stopVersions.get(serverName) || 0;
    const checkStopped = () => {
      if (this.stoppedServers.has(serverName) || version !== (this.stopVersions.get(serverName) || 0)) {
        throw new Error('Tiled activation was canceled by Stop.');
      }
    };
    checkStopped();

    const profile = await loadTiledProfile(serverConfig.config_file_location);
    checkStopped();
    const tiledServer = this.getTiledApiBaseUrl(serverName, profile);
    const result = await updateAflTiledConfig(
      this.aflGlobalConfigPath,
      tiledServer,
      profile.apiKey
    );
    checkStopped();
    this.activeTiledServerName = serverName;
    this.activeTiledConnection = {
      serverName,
      tiledServer: result.record.tiled_server,
      tiledApiKey: result.record.tiled_api_key
    };
    log.info(`${serverName}: Activated ${result.record.tiled_server} in AFL global config ${this.aflGlobalConfigPath}`);
    return result;
  }

  async configureTiledForLaunch(serverName) {
    const serverConfig = this.config[serverName];
    const driverVersion = this.stopVersions.get(serverName) || 0;
    const active = await this.discoverActiveTiledConnection();
    if (!active) return null;
    const tiledName = active.serverName;
    const tiledVersion = this.stopVersions.get(tiledName) || 0;
    const checkStopped = () => {
      if (this.stoppedServers.has(serverName) || this.stoppedServers.has(tiledName) ||
          driverVersion !== (this.stopVersions.get(serverName) || 0) ||
          tiledVersion !== (this.stopVersions.get(tiledName) || 0)) {
        throw new Error('Tiled connection setup was canceled by Stop.');
      }
    };
    checkStopped();
    const tiledConfig = this.config[tiledName];
    let tiledApiKey = active.tiledApiKey;
    let url = new URL(active.tiledServer);
    if (tiledConfig?.server_type === 'tiled') {
      const health = await this.probeServerHealth(tiledName);
      if (!health.ok) {
        throw new Error(`Current Tiled launcher "${tiledName}" is unavailable: ${health.reason || 'health check failed'}`);
      }
      const profile = await loadTiledProfile(tiledConfig.config_file_location);
      url = new URL(this.getTiledApiBaseUrl(tiledName, profile));
      tiledApiKey = profile.apiKey;
    }

    const localAccount = isLocalHost(serverConfig.host) &&
      (!serverConfig.username || serverConfig.username === os.userInfo().username);
    if (url.protocol === 'https:' && isLocalHost(url.hostname) && !isLocalHost(serverConfig.host)) {
      url = new URL(await this.getRemoteReachableTiledUrl(serverName, url.toString()));
    }

    // Serialize updates to one account so simultaneous driver starts preserve
    // the existing global configuration and its history.
    const account = this.getCredentialId(serverName);
    const previous = this.tiledConfigUpdates.get(account) || Promise.resolve();
    let remotePath;
    const update = previous.catch(() => {}).then(async () => {
      let tunnel;
      let addedOwner = false;
      try {
        checkStopped();
        if (!isLocalHost(serverConfig.host) && url.protocol === 'http:') {
          ({ tunnel, addedOwner } = await this.ensureTiledTunnel(serverName, url, tiledName));
          url = tunnel.url;
        }
        checkStopped();
        // Verify the endpoint the driver will actually use, including the
        // reverse tunnel, before changing config or starting its process.
        const reachable = await this.probeTiledFromDriverHost(serverName, url.toString(), tiledApiKey);
        if (!reachable.success) {
          throw new Error(`Tiled connection failed before launch; address ${url}: ${reachable.error}`);
        }
        checkStopped();
        if (localAccount) {
          await updateAflTiledConfig(this.aflGlobalConfigPath, url.toString(), tiledApiKey);
        } else {
          const homePath = await this.getRemoteHomePath(serverConfig.host, serverConfig.username, serverName);
          remotePath = `${homePath}/.afl/config.json`;
          const current = await this.readRemoteFile(serverConfig.host, remotePath, serverName);
          if (!current.success && !/no such file|enoent/i.test(current.error || '')) {
            throw new Error(`Could not read remote AFL global config: ${current.error}`);
          }
          const config = current.success ? JSON.parse(current.data) : {};
          const result = appendAflTiledConfig(config, url.toString(), tiledApiKey);
          checkStopped();
          const saved = await this.writeRemoteFile(
            serverConfig.host, remotePath, `${JSON.stringify(result.config, null, 4)}\n`, serverName, { mode: 0o600, atomic: true }
          );
          if (!saved.success) throw new Error(`Could not update remote AFL global config: ${saved.error}`);
        }
        checkStopped();
        this.releaseTiledTunnels(serverName, tunnel);
        if (tunnel) this.tiledTunnelSources.set(serverName, tiledName);
      } catch (error) {
        if (addedOwner) this.releaseTiledTunnelOwner(tunnel, serverName);
        throw error;
      }
    });
    this.tiledConfigUpdates.set(account, update);
    try {
      await update;
    } finally {
      if (this.tiledConfigUpdates.get(account) === update) this.tiledConfigUpdates.delete(account);
    }
    log.info(`${serverName}: Configured Tiled launcher "${tiledName}" at ${url} for this driver`);
    return {
      success: true, tiledServer: url.toString().replace(/\/$/, ''), verified: true,
      ...(remotePath ? { remotePath } : {})
    };
  }

  async discoverActiveTiledConnection() {
    if (this.activeTiledServerName && this.activeTiledConnection?.serverName !== this.activeTiledServerName &&
        this.config[this.activeTiledServerName]?.server_type === 'tiled') {
      const serverName = this.activeTiledServerName;
      const version = this.stopVersions.get(serverName) || 0;
      const profile = await loadTiledProfile(this.config[serverName].config_file_location);
      if (this.stoppedServers.has(serverName) || version !== (this.stopVersions.get(serverName) || 0) ||
          this.activeTiledServerName !== serverName) return null;
      this.activeTiledConnection = {
        serverName,
        tiledServer: this.getTiledApiBaseUrl(serverName, profile),
        tiledApiKey: profile.apiKey
      };
      return this.activeTiledConnection;
    }
    if (this.activeTiledConnection) return this.activeTiledConnection;
    const tiledServers = this.getServerEntries().filter(([, server]) =>
      server.server_type === 'tiled' && server.active !== false
    ).map(([name]) => name).filter(name => !this.stoppedServers.has(name));
    // Prefer the conventional card after reopening, then discover any other
    // enabled Tiled service. Explicit session selection wins.
    tiledServers.sort((a, b) => Number(b.trim().toLowerCase() === 'tiled') - Number(a.trim().toLowerCase() === 'tiled'));
    for (const tiledName of tiledServers) {
      const version = this.stopVersions.get(tiledName) || 0;
      const health = await this.probeServerHealth(tiledName);
      if (!health.ok || this.stoppedServers.has(tiledName) ||
          version !== (this.stopVersions.get(tiledName) || 0)) continue;
      try {
        await this.activateTiledForSession(tiledName);
        return this.activeTiledConnection;
      } catch (error) {
        log.warn(`${tiledName}: Could not activate reachable Tiled service for drivers: ${error.message}`);
      }
    }
    return null;
  }

  async getRemoteReachableTiledUrl(serverName, tiledServer) {
    const url = new URL(tiledServer);
    if (!isLocalHost(url.hostname)) return url.toString().replace(/\/$/, '');
    const result = await this.executeCommand(serverName, `printf '%s\\n' "$SSH_CONNECTION"`, 5000, { quiet: true });
    const address = String(result.output || '').trim().split(/\s+/)[0];
    if (!result.success || result.code !== 0 || !isIP(address)) {
      throw new Error('Could not determine the control computer address for the current Tiled service.');
    }
    url.hostname = address.includes(':') ? `[${address}]` : address;
    return url.toString().replace(/\/$/, '');
  }

  async probeTiledFromDriverHost(serverName, tiledServer, tiledApiKey) {
    const metadataUrl = new URL('api/v1/metadata/', `${tiledServer.replace(/\/$/, '')}/`).toString();
    const authenticated = Boolean(String(tiledApiKey || '').trim());
    const curlCommand = authenticated
      ? `IFS= read -r TILED_API_KEY; curl --silent --show-error --output /dev/null --write-out '%{http_code}' --max-time 3 --header "Authorization: Apikey $TILED_API_KEY" ${shellQuote(metadataUrl)}`
      : `curl --silent --show-error --output /dev/null --write-out '%{http_code}' --max-time 3 ${shellQuote(metadataUrl)}`;
    const pythonProbe = [
      'import sys, urllib.error, urllib.request',
      `api_key = sys.stdin.readline().rstrip('\\r\\n') if ${authenticated ? 'True' : 'False'} else ''`,
      "headers = {'Authorization': 'Apikey ' + api_key} if api_key else {}",
      'request = urllib.request.Request(sys.argv[1], headers=headers)',
      'opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))',
      'try:',
      '    with opener.open(request, timeout=3) as response:',
      '        print(response.status)',
      'except urllib.error.HTTPError as error:',
      '    print(error.code)',
      'except urllib.error.URLError as error:',
      "    print('Tiled request failed: ' + str(error.reason), file=sys.stderr)",
      '    sys.exit(1)',
      'except (OSError, ValueError) as error:',
      "    print('Tiled request failed: ' + type(error).__name__, file=sys.stderr)",
      '    sys.exit(1)'
    ].join('\n');
    const command = `if command -v curl >/dev/null 2>&1; then ${curlCommand}; ` +
      `elif command -v python3 >/dev/null 2>&1; then python3 -c ${shellQuote(pythonProbe)} ${shellQuote(metadataUrl)}; ` +
      "else printf '%s\\n' 'Neither curl nor python3 is available for the Tiled pre-launch check.' >&2; exit 127; fi";
    const result = await this.executeCommand(serverName, command, 5000,
      { quiet: true, ...(authenticated ? { stdin: `${tiledApiKey}\n` } : {}) });
    const output = String(result.output || '').trim();
    const statusCode = output.match(/(?:^|\n)([1-5]\d{2})$/)?.[1];
    if (!result.success || result.code !== 0 || !statusCode || Number(statusCode) < 200 || Number(statusCode) >= 300) {
      return { success: false, error: result.error ||
        (statusCode ? `Tiled returned HTTP ${statusCode}` :
          output ? `Tiled probe failed: ${output}` : 'Tiled did not return an HTTP status') };
    }
    return { success: true, metadataUrl, statusCode: Number(statusCode) };
  }

  async syncActiveTiledConfigForDriver(serverName) {
    try {
      return await this.configureTiledForLaunch(serverName) || { success: true, skipped: true };
    } catch (error) {
      log.error(`${serverName}: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  clearActiveTiledConnection(serverName) {
    if (this.activeTiledServerName === serverName) this.activeTiledServerName = null;
    if (this.activeTiledConnection?.serverName === serverName) this.activeTiledConnection = null;
  }

  async ensureTiledTunnel(serverName, url, tiledName) {
    const account = this.getCredentialId(serverName);
    const key = JSON.stringify([account, url.origin]);
    let tunnel = this.tiledTunnels.get(key);
    if (!tunnel) {
      tunnel = new TiledTunnel({
        targetUrl: url,
        log,
        connect: () => {
          const owner = [...tunnel.serverNames].find(name => this.getCredentialId(name) === account);
          if (!owner) throw new Error('No driver owns this Tiled tunnel.');
          return this.connectWithAvailableKeys(owner, 10000, { keepaliveInterval: 10000, keepaliveCountMax: 3 });
        }
      });
      this.tiledTunnels.set(key, tunnel);
    }
    const addedOwner = !tunnel.serverNames.has(serverName);
    tunnel.serverNames.add(serverName);
    if (tiledName && !this.tiledTunnelSources.has(serverName)) {
      this.tiledTunnelSources.set(serverName, tiledName);
    }
    try {
      await tunnel.ensureReady();
      return { tunnel, addedOwner };
    } catch (error) {
      if (addedOwner) this.releaseTiledTunnelOwner(tunnel, serverName);
      throw error;
    }
  }

  releaseTiledTunnelOwner(tunnel, serverName) {
    tunnel.serverNames.delete(serverName);
    if (![...this.tiledTunnels.values()].some(current => current.serverNames.has(serverName))) {
      this.tiledTunnelSources.delete(serverName);
    }
    if (tunnel.serverNames.size) return;
    tunnel.close();
    for (const [key, current] of this.tiledTunnels) {
      if (current === tunnel) this.tiledTunnels.delete(key);
    }
  }

  releaseTiledTunnels(serverName, except = null) {
    for (const tunnel of this.tiledTunnels.values()) {
      if (tunnel !== except && tunnel.serverNames.has(serverName)) this.releaseTiledTunnelOwner(tunnel, serverName);
    }
  }

  closeTiledTunnels() {
    for (const tunnel of this.tiledTunnels.values()) tunnel.close();
    this.tiledTunnels.clear();
    this.tiledTunnelSources.clear();
  }

  releaseServerConnections(serverName) {
    this.releaseTiledTunnels(serverName);
    // Tiled cards own the service selection; their tunnels are held by driver
    // names. Stopping the source must release those owners too.
    for (const [driverName, tiledName] of this.tiledTunnelSources) {
      if (tiledName === serverName) this.releaseTiledTunnels(driverName);
    }
    this.clearActiveTiledConnection(serverName);
    delete this.screenSessionCache[this.getCredentialId(serverName)];
  }

  async ensureScreenDetached(serverName) {
    const screenName = this.config[serverName].screen_name;
    const getSession = async () => {
      const statusResult = await this.executeCommand(serverName, 'screen -ls', 5000);
      if (!statusResult.success) {
        return { error: statusResult.error || 'could not verify screen state' };
      }
      return {
        session: parseScreenSessions(statusResult.output)
          .find(item => item.name === screenName && item.state !== 'dead')
      };
    };

    let { session, error } = await getSession();
    if (error) return { ok: false, reason: error };
    if (!session) return { ok: false, reason: `screen session "${screenName}" exited` };
    if (session.state === 'detached') return { ok: true };

    if (session.state !== 'attached') {
      return { ok: false, reason: `screen session is ${session.state}, not detached` };
    }

    // A user may have joined the session while the server was starting.  Send
    // the screen command only in that case: `screen -X detach` errors for an
    // already-detached session.
    const detachResult = await this.executeCommand(
      serverName,
      `screen -S ${shellQuote(screenName)} -X detach`,
      5000
    );
    if (!detachResult.success || (detachResult.code !== 0 && detachResult.code !== null)) {
      return {
        ok: false,
        reason: detachResult.error || `screen detach command exited with code ${detachResult.code}`
      };
    }

    ({ session, error } = await getSession());
    if (error) return { ok: false, reason: error };
    if (!session) return { ok: false, reason: `screen session "${screenName}" exited while detaching` };
    if (session.state !== 'detached') return { ok: false, reason: `screen session is ${session.state}, not detached` };
    return { ok: true };
  }

  async resolveModuleConfigPath(serverName, serverConfig) {
    const localPath = serverConfig.config_file_location?.trim();
    if (!localPath) return { success: true, configPath: null };

    let content;
    try {
      content = await fs.readFile(localPath, 'utf8');
    } catch (error) {
      const message = error.code === 'ENOENT'
        ? `Config file does not exist on this computer: ${localPath}`
        : `Could not read config file ${localPath}: ${error.message}`;
      log.error(`${serverName}: ${message}`);
      return { success: false, error: message };
    }
    log.info(`${serverName}: Read launcher config file from ${localPath} (${Buffer.byteLength(content, 'utf8')} bytes)`);

    const extension = path.extname(localPath);
    const safeServerName = serverName.replace(/[^a-zA-Z0-9._-]/g, '_');

    if (isLocalHost(serverConfig.host)) {
      log.debug(`${serverName}: Using local config file ${localPath}`);
      return { success: true, configPath: localPath };
    }

    const homePath = await this.getRemoteHomePath(serverConfig.host, serverConfig.username, serverName);
    const remotePath = `${homePath}/.afl/configs/${safeServerName}.launch-config${extension}`;
    const upload = await this.writeRemoteFile(serverConfig.host, remotePath, content, serverName);
    if (!upload.success) {
      const message = `Could not copy config file to ${serverConfig.host}: ${upload.error}`;
      log.error(`${serverName}: ${message}`);
      return { success: false, error: message };
    }

    log.info(`${serverName}: Copied local config file to ${remotePath}`);
    return { success: true, configPath: remotePath };
  }

  async resolveScriptPath(serverName, serverConfig) {
    const localPath = serverConfig.script_file_location?.trim();
    if (!localPath) return { success: true, scriptPath: serverConfig.server_script, localFile: false };
    let content;
    try {
      content = await fs.readFile(localPath, 'utf8');
    } catch (error) {
      return { success: false, error: `Could not read script file on this computer ${localPath}: ${error.message}` };
    }
    const safeServerName = serverName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filename = `${safeServerName}.launch-script${path.extname(localPath) || '.sh'}`;
    let scriptPath;
    if (isLocalHost(serverConfig.host) && serverConfig.username === os.userInfo().username) {
      scriptPath = path.join(path.dirname(this.aflGlobalConfigPath), 'scripts', filename);
      try {
        await fs.mkdir(path.dirname(scriptPath), { recursive: true });
        await fs.writeFile(scriptPath, content, { mode: 0o700 });
        await fs.chmod(scriptPath, 0o700);
      } catch (error) {
        return { success: false, error: `Could not prepare launcher script: ${error.message}` };
      }
    } else {
      const homePath = await this.getRemoteHomePath(serverConfig.host, serverConfig.username, serverName);
      scriptPath = `${homePath}/.afl/scripts/${filename}`;
      const copied = await this.writeRemoteFile(serverConfig.host, scriptPath, content, serverName, { mode: 0o700 });
      if (!copied.success) return { success: false, error: `Could not copy launcher script to ${serverConfig.host}: ${copied.error}` };
    }
    log.info(`${serverName}: Prepared local script ${localPath} at ${scriptPath}`);
    return { success: true, scriptPath, localFile: true, hasShebang: content.startsWith('#!') };
  }

  isDockerComposeManaged(serverConfig) {
    return serverConfig?.server_type === 'tiled' &&
      serverConfig?.tiled_management?.type === 'docker_compose';
  }

  getDockerComposeCommand(serverConfig, args) {
    const management = serverConfig.tiled_management;
    return `cd ${shellQuote(management.projectDirectory)} && docker compose ${args}`;
  }

  getSudoDockerComposeCommand(serverConfig, args, prompt = '') {
    const command = this.getDockerComposeCommand(serverConfig, args);
    return `sudo -S -p ${shellQuote(prompt)} -i sh -lc ${shellQuote(command)}`;
  }

  getSudoPrompt() {
    return SUDO_PROMPT;
  }

  executeDockerComposeCommand(serverName, args, timeout = 0, options = {}) {
    const serverConfig = this.config[serverName];
    const password = this.getSessionPassword(serverName);
    if (!password) {
      return Promise.resolve({
        success: false,
        authenticationRequired: true,
        error: 'A password is required for sudo on the NAS.'
      });
    }
    return this.executeCommand(
      serverName,
      this.getSudoDockerComposeCommand(serverConfig, args),
      timeout,
      { ...options, stdin: `${password}\n` }
    );
  }

  getDockerComposeStartCommand(serverConfig) {
    const management = serverConfig.tiled_management;
    const directory = shellQuote(management.projectDirectory);
    const service = shellQuote(management.service);
    return [
      `if ! test -d ${directory}; then printf '%s\\n' '${COMPOSE_PROJECT_MISSING}'; exit 40; fi`,
      `cd ${directory} || exit 40`,
      `if ! docker compose config --services | grep -Fx -- ${service} >/dev/null; then printf '%s\\n' '${COMPOSE_SERVICE_MISSING}'; exit 41; fi`,
      `if [ -n "$(docker compose ps --status running --quiet ${service})" ]; then printf '%s\\n' '${COMPOSE_ALREADY_RUNNING}'; else docker compose up -d ${service}; fi`
    ].join('; ');
  }

  getJoinCommand(serverName) {
    if (isExistingTiled(this.config[serverName])) throw new Error(existingTiledError);
    const serverConfig = this.config[serverName];
    if (!serverConfig) throw new Error(`Server not found: ${serverName}`);
    if (this.isDockerComposeManaged(serverConfig)) {
      const management = serverConfig.tiled_management;
      return this.getSudoDockerComposeCommand(
        serverConfig,
        `exec ${shellQuote(management.service)} ${shellQuote(management.joinShell)}`,
        SUDO_PROMPT
      );
    }
    return `screen -x ${shellQuote(serverConfig.screen_name)}`;
  }

  async startServer(serverName, options = {}) {
    if (isExistingTiled(this.config[serverName])) return { success: false, error: existingTiledError };
    log.info(`Starting server: ${serverName}`);
    this.stoppedServers.delete(serverName);
    const version = this.stopVersions.get(serverName) || 0;
    const isCanceled = () => this.stoppedServers.has(serverName) ||
      version !== (this.stopVersions.get(serverName) || 0);
    const serverConfig = this.config[serverName];
    
    if (!serverConfig) {
      log.error(`Cannot start server: ${serverName} not found in config`);
      return { success: false, error: 'Server not found' };
    }
    try {
      if (serverConfig.config_file_location) await this.prepareTiledServer(serverConfig);
    } catch (error) {
      return { success: false, error: error.message };
    }
    if (this.isDockerComposeManaged(serverConfig)) {
      let launchContext;
      if (typeof options.onBeforeLaunch === 'function') launchContext = await options.onBeforeLaunch();
      const password = this.getSessionPassword(serverName);
      if (!password) {
        return { success: false, authenticationRequired: true, error: 'A password is required for sudo on the NAS.' };
      }
      const result = await this.executeCommand(
        serverName,
        `sudo -S -p '' -i sh -lc ${shellQuote(this.getDockerComposeStartCommand(serverConfig))}`,
        0,
        { stdin: `${password}\n` }
      );
      if (!result.success || (result.code !== 0 && result.code !== null)) {
        let error = result.error || `Docker Compose validation/start exited with code ${result.code}`;
        if (String(result.output || '').includes(COMPOSE_PROJECT_MISSING)) {
          error = `Docker Compose project directory does not exist: ${serverConfig.tiled_management.projectDirectory}`;
        } else if (String(result.output || '').includes(COMPOSE_SERVICE_MISSING)) {
          error = `Docker Compose service "${serverConfig.tiled_management.service}" is not declared in ${serverConfig.tiled_management.projectDirectory}`;
        }
        return { ...result, success: false, error };
      }
      if (typeof options.onLaunched === 'function') await options.onLaunched(launchContext);
      const health = await this.waitForServerHealth(
        serverName,
        serverConfig.health_check_attempts || 20,
        serverConfig.health_check_interval_ms || 1000
      );
      if (!health.ok) {
        const reason = health.statusCode ? `HTTP ${health.statusCode}` : health.reason;
        return { success: false, error: `Container started but Tiled is not reachable at ${health.url}: ${reason}`, health };
      }
      try {
        await this.activateTiledForSession(serverName);
      } catch (error) {
        return { success: false, error: `Tiled is running, but AFL global configuration could not be updated: ${error.message}`, health };
      }
      return {
        ...result,
        alreadyRunning: String(result.output || '').includes(COMPOSE_ALREADY_RUNNING),
        health
      };
    }
    if (serverConfig.external_service) {
      return { success: false, external: true, error: 'This Tiled profile does not define a management backend.' };
    }
    let launchPort;
    if ((serverConfig.server_type !== 'tiled' || isTiledProxy(serverConfig)) && serverConfig.httpPort != null) {
      launchPort = Number(serverConfig.httpPort);
      if (!Number.isInteger(launchPort) || launchPort < 1 || launchPort > 65535) {
        return { success: false, error: 'Invalid HTTP port: HTTP port must be an integer between 1 and 65535.' };
      }
    }

    let launchConfigPath = null;
    let scriptResult;
    if (serverConfig.server_module || serverConfig.server_type === 'tiled') {
      const configResult = await this.resolveModuleConfigPath(serverName, serverConfig);
      if (!configResult.success) return configResult;
      launchConfigPath = configResult.configPath;
    }
    const hasScript = !!(serverConfig.script_file_location || serverConfig.server_script);
    if (!serverConfig.server_module && serverConfig.server_type !== 'tiled' && hasScript) {
      scriptResult = await this.resolveScriptPath(serverName, serverConfig);
      if (!scriptResult.success) return scriptResult;
    }
    if (serverConfig.server_type !== 'tiled' && (serverConfig.server_module || hasScript)) {
      const tiledConfig = await this.syncActiveTiledConfigForDriver(serverName);
      if (!tiledConfig.success) {
        return { success: false, error: `Driver was not launched because its Tiled configuration could not be synchronized: ${tiledConfig.error}` };
      }
    }
    
    // Detect remote OS to use appropriate screen options
    const remoteOs = await this.getRemoteOs(serverName);
    const isMacOs = remoteOs === 'darwin';
    log.debug(`${serverName}: Remote OS is ${remoteOs}, isMacOs=${isMacOs}`);
    
    const screenLogPath = path.join('.afl', `${serverConfig.screen_name}.screenlog`);
    let startCommand;

    // Build screen logging options based on OS
    // macOS screen doesn't support -Logfile option, only -L (logs to screenlog.0 in cwd)
    // Linux GNU screen supports -L -Logfile <path>
    let screenLogOpts;
    if (isMacOs) {
      // On macOS, we can't specify logfile location with screen
      // Instead, we'll redirect output within the command
      screenLogOpts = '';
      log.debug(`${serverName}: Using macOS-compatible screen options (no -Logfile)`);
    } else {
      screenLogOpts = `-L -Logfile $\{HOME}/${screenLogPath}`;
      log.debug(`${serverName}: Using Linux screen options with -Logfile`);
    }

    if (serverConfig.server_module) {
      let command = `python -m ${serverConfig.server_module}`;
      if (launchPort !== undefined) {
        command = `env AFL_HTTP_PORT=${shellQuote(launchPort)} ${command} --port ${launchPort}`;
      }
      if (launchConfigPath) {
        command += ` --config ${shellQuote(launchConfigPath)}`;
        log.info(`${serverName}: Launching server with provided config file ${launchConfigPath}`);
        log.debug(`${serverName}: Using config file ${launchConfigPath}`);
      }
      log.debug(`${serverName}: Using server_module: ${serverConfig.server_module}`);
      if (serverConfig.env_type === 'pip' && serverConfig.virtualenv_path) {
        command = `source ${shellQuote(path.posix.join(serverConfig.virtualenv_path, 'bin', 'activate'))} && ${command}`;
      } else if (serverConfig.conda_env) {
        command = `conda activate ${shellQuote(serverConfig.conda_env)} && ${command}`;
      }
      
      // On macOS, redirect output to log file since screen can't do it
      if (isMacOs) {
        command = `${command} >> $\{HOME}/${screenLogPath} 2>&1`;
      }
      
      startCommand = `screen -d -m ${screenLogOpts} -S ${serverConfig.screen_name} ${serverConfig.shell} -ci ${shellQuote(command)}`;
    } else if (serverConfig.server_type === 'tiled') {
      if (!launchConfigPath) {
        return { success: false, error: 'Tiled requires a config file location.' };
      }
      const tiledConfigDirectory = path.dirname(launchConfigPath);
      let command;
      if (isTiledProxy(serverConfig)) {
        command = `python -u -m AFL.automation.shared.TiledProxyDriver --config ${shellQuote(launchConfigPath)} --port ${shellQuote(launchPort)} --host ${shellQuote(isLocalHost(serverConfig.host) ? '127.0.0.1' : '0.0.0.0')}`;
      } else {
        // Native catalogs can have relative storage paths.
        command = `cd ${shellQuote(tiledConfigDirectory)} && tiled serve config ${shellQuote(launchConfigPath)}`;
      }
      // Keep the start path consistent with tiled/start_tiled.sh.
      if (serverConfig.env_type === 'pip' && serverConfig.virtualenv_path) {
        command = `source ${shellQuote(path.join(serverConfig.virtualenv_path, 'bin', 'activate'))} && ${command}`;
      } else {
        command = `conda activate ${shellQuote(serverConfig.conda_env || 'afl_agent')} && ${command}`;
      }
      if (isMacOs) {
        command = `${command} >> $\{HOME}/${screenLogPath} 2>&1`;
      }
      startCommand = `screen -d -m ${screenLogOpts} -S ${serverConfig.screen_name} ${serverConfig.shell || 'bash'} -ci ${shellQuote(command)}`;
    } else if (hasScript) {
      let scriptCommand = scriptResult.localFile
        ? (scriptResult.hasShebang ? shellQuote(scriptResult.scriptPath) : `${shellQuote(serverConfig.shell || 'bash')} ${shellQuote(scriptResult.scriptPath)}`)
        : serverConfig.server_script;
      if (launchPort !== undefined) {
        scriptCommand = `env AFL_HTTP_PORT=${shellQuote(launchPort)} ${scriptCommand}`;
      }
      log.debug(`${serverName}: Using script: ${scriptResult.scriptPath}`);
      if (isMacOs) {
        // Wrap script to redirect output on macOS
        startCommand = `screen -d -m ${screenLogOpts} -S ${shellQuote(serverConfig.screen_name)} ${serverConfig.shell || 'bash'} -c ${shellQuote(`${scriptCommand} >> "$\{HOME}/${screenLogPath}" 2>&1`)}`;
      } else {
        startCommand = `screen -d -m ${screenLogOpts} -S ${shellQuote(serverConfig.screen_name)} ${scriptCommand}`;
      }
    } else {
      log.error(`${serverName}: No server module or script specified`);
      return { success: false, error: 'No server_module, script_file_location, or server_script specified in config' };
    }

    let launchContext;
    if (typeof options.onBeforeLaunch === 'function') {
      launchContext = await options.onBeforeLaunch();
    }

    if (isCanceled()) return { success: false, canceled: true, error: 'Server launch was canceled by Stop.' };
    log.info(`${serverName}: Executing start command`);
    log.debug(`${serverName}: Command: ${startCommand}`);
    const result = await this.executeCommand(serverName, startCommand, 10000, { isCanceled });
    if (isCanceled()) {
      // A command already sent over SSH may have launched after the first
      // cleanup snapshot. Verify cleanup again before completing this launch.
      const cleanup = await this.stopServer(serverName);
      return { ...cleanup, success: false, canceled: true,
        error: cleanup.success ? 'Server launch was canceled by Stop.' : cleanup.error };
    }
    
    if (!result.success) {
      log.error(`${serverName}: Failed to start server - SSH connection failed`);
      return result;
    }
    
    // Log the command output for debugging
    if (result.output && result.output.trim()) {
      log.debug(`${serverName}: Command output:\n${result.output}`);
    }
    
    // Check the exit code - screen -d -m should return 0 on success
    if (result.code !== 0 && result.code !== null) {
      log.error(`${serverName}: Start command failed with exit code ${result.code}`);
      if (result.output && result.output.trim()) {
        log.error(`${serverName}: Command output:\n${result.output}`);
      }
      return { success: false, error: `Start command exited with code ${result.code}`, output: result.output };
    }

    // GNU Screen buffers logfile output for 10 seconds by default. Reduce the
    // flush interval so the combined logs view closely follows server output.
    if (!isMacOs) {
      const flushResult = await this.executeCommand(
        serverName,
        `screen -S ${shellQuote(serverConfig.screen_name)} -X logfile flush 1`,
        5000
      );
      if (!flushResult.success || (flushResult.code !== 0 && flushResult.code !== null)) {
        const error = flushResult.error || `command exited with code ${flushResult.code}`;
        log.warn(`${serverName}: Could not set Screen logfile flush interval to 1 second: ${error}`);
      } else {
        log.debug(`${serverName}: Set Screen logfile flush interval to 1 second`);
      }
    }

    // The screen and its logfile now exist. Start observers before health
    // checks so startup output is not lost while waiting for HTTP readiness.
    if (typeof options.onLaunched === 'function') {
      await options.onLaunched(launchContext);
    }
    
    const health = await this.waitForServerHealth(
      serverName,
      serverConfig.health_check_attempts || 20,
      serverConfig.health_check_interval_ms || 1000
    );
    if (!health.ok) {
      const reason = health.statusCode ? `HTTP ${health.statusCode}` : health.reason;
      const warning = `Server process started but HTTP is not reachable at ${health.url}: ${reason}`;
      const detached = await this.ensureScreenDetached(serverName);
      if (!detached.ok) {
        const error = `${warning}; screen session is unavailable: ${detached.reason}`;
        log.error(`${serverName}: ${error}`);
        return { success: false, error, health };
      }

      // Some AFL drivers intentionally continue without a Tiled backend after
      // their own connection retries. A live Screen session is therefore a
      // successful (but degraded) launch even if HTTP is not ready yet.
      const runtimeConfig = await this.updateAndonRuntimeConfig(serverName, 'running');
      const runtimeWarning = runtimeConfig.success
        ? warning
        : `${warning}; Andon runtime config was not updated: ${runtimeConfig.error || 'unknown error'}`;
      log.warn(`${serverName}: ${runtimeWarning}`);
      return {
        ...result,
        success: true,
        degraded: true,
        warning: runtimeWarning,
        health,
        screenState: 'detached'
      };
    }

    if (serverConfig.server_type === 'tiled') {
      try {
        await this.activateTiledForSession(serverName);
      } catch (error) {
        return { success: false, error: `Tiled is running, but AFL global configuration could not be updated: ${error.message}`, health };
      }
    }

    const detached = await this.ensureScreenDetached(serverName);
    if (!detached.ok) {
      const error = `Server is reachable at ${health.url}, but its screen session could not be detached: ${detached.reason}`;
      log.error(`${serverName}: ${error}`);
      return { success: false, error, health };
    }

    const runtimeConfig = await this.updateAndonRuntimeConfig(serverName, 'running');
    if (!runtimeConfig.success) {
      const error = `Server started, but Andon runtime config could not be updated: ${runtimeConfig.error || 'unknown error'}`;
      log.error(`${serverName}: ${error}`);
      return { success: false, error, health };
    }

    log.info(`${serverName}: Server started, passed health check, and screen session is active`);
    return { ...result, health };
  }

  getServerStopSpec(serverName) {
    const server = this.config[serverName];
    const safeName = serverName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const paths = [];
    if (server.config_file_location) {
      paths.push(isLocalHost(server.host) ? server.config_file_location :
        `~/.afl/configs/${safeName}.launch-config${path.extname(server.config_file_location)}`);
    }
    if (server.script_file_location) {
      paths.push(`~/.afl/scripts/${safeName}.launch-script${path.extname(server.script_file_location) || '.sh'}`);
    } else if (server.server_script && !/[\s;&|]/.test(server.server_script)) {
      paths.push(server.server_script);
    }
    return {
      screenName: server.screen_name,
      module: server.server_module || (isTiledProxy(server) ? 'AFL.automation.shared.TiledProxyDriver' : ''),
      port: server.httpPort,
      kind: server.server_type === 'tiled' ? 'tiled' : 'script',
      paths
    };
  }

  runServerStop(serverName, spec) {
    const server = this.config[serverName];
    const python = server.env_type === 'pip' && server.virtualenv_path
      ? path.posix.join(server.virtualenv_path, 'bin', 'python') : 'python3';
    if (process.platform !== 'win32' && isLocalHost(server.host) &&
        (!server.username || server.username === os.userInfo().username)) {
      // Spawn before the first await: local cleanup must not depend on an SSH
      // handshake completing while the launching terminal is shutting down.
      return this.localStop(spec, python);
    }
    const invocation = `${shellQuote(python)} -c ${shellQuote(workerSource)} ${shellQuote(JSON.stringify(spec))}`;
    // SSH may disconnect during GUI shutdown. Once started, nohup lets this
    // bounded worker complete independently of the SSH channel.
    return this.executeCommand(serverName, `nohup ${invocation}`, STOP_TIMEOUT_MS);
  }

  beginLocalShutdown(serverNames) {
    const localNames = serverNames.filter(name => {
      const server = this.config[name];
      return process.platform !== 'win32' && server && !server.external_service && !isExistingTiled(server) &&
        !this.isDockerComposeManaged(server) && isLocalHost(server.host) &&
        (!server.username || server.username === os.userInfo().username);
    });
    if (!localNames.length) return;
    const isTiled = name => this.config[name].server_type === 'tiled';
    const groups = [localNames.filter(name => !isTiled(name)), localNames.filter(isTiled)]
      .map(names => names.map(name => ({ name, spec: this.getServerStopSpec(name) })));
    const first = this.config[localNames[0]];
    const python = first.env_type === 'pip' && first.virtualenv_path
      ? path.posix.join(first.virtualenv_path, 'bin', 'python') : 'python3';
    // Queue a fallback before the first await. Normal shutdown still controls
    // the order across local and remote drivers. If the terminal kills Andon
    // before its later Tiled phase, this worker finishes local cleanup.
    this.localStop({ watchParent: process.pid, groups }, python, undefined, 90000)
      .then(result => {
        if (!result.success || result.code !== 0) log.error('Local shutdown fallback failed:', result.error || result.output);
      }).catch(error => log.error('Local shutdown fallback failed:', error.message));
  }

  async stopServer(serverName) {
    if (isExistingTiled(this.config[serverName])) return { success: false, error: existingTiledError };
    log.info(`Stopping server: ${serverName}`);
    const serverConfig = this.config[serverName];
    
    if (!serverConfig) {
      log.error(`Cannot stop server: ${serverName} not found in config`);
      return { success: false, error: 'Server not found' };
    }
    this.stoppedServers.add(serverName);
    this.stopVersions.set(serverName, (this.stopVersions.get(serverName) || 0) + 1);
    if (this.isDockerComposeManaged(serverConfig)) {
      // A NAS-hosted Tiled service is shared infrastructure. Stop means
      // disconnect this Andon session; it must not stop or alter the remote
      // Docker Compose service.
      this.releaseServerConnections(serverName);
      return {
        success: true,
        disconnected: true,
        status: false,
        managementType: 'docker_compose',
        screenState: 'disconnected'
      };
    }
    if (serverConfig.external_service) {
      this.releaseServerConnections(serverName);
      return { success: false, external: true, error: 'This Tiled profile does not define a management backend.' };
    }
    
    let result;
    try {
      result = parseStopResult(await this.runServerStop(serverName, this.getServerStopSpec(serverName)));
    } catch (error) {
      result = { success: false, error: error.message };
    } finally {
      // Release forwards and reconnect timers even if SSH or process cleanup
      // fails. The failed result retains the card for a subsequent Stop retry.
      this.releaseServerConnections(serverName);
    }
    if (result.success) {
      log.info(`${serverName}: Server shutdown verified`);
      if (result.warning) log.warn(`${serverName}: ${result.warning}`);
      const runtimeConfig = await this.updateAndonRuntimeConfig(serverName, 'stopped');
      if (!runtimeConfig.success) {
        log.error(`${serverName}: Andon runtime config could not be updated after stop: ${runtimeConfig.error || 'unknown error'}`);
        return { success: false, error: runtimeConfig.error || 'Failed to update Andon runtime config' };
      }
    } else {
      log.error(`${serverName}: Failed to stop server`);
    }
    
    return result;
  }

  async restartServer(serverName, options = {}) {
    if (isExistingTiled(this.config[serverName])) return { success: false, error: existingTiledError };
    log.info(`Restarting server: ${serverName}`);
    const serverConfig = this.config[serverName];
    if (this.isDockerComposeManaged(serverConfig)) {
      this.stoppedServers.delete(serverName);
      let launchContext;
      if (typeof options.onBeforeLaunch === 'function') launchContext = await options.onBeforeLaunch();
      const management = serverConfig.tiled_management;
      const result = await this.executeDockerComposeCommand(serverName, `restart ${shellQuote(management.service)}`);
      if (!result.success || (result.code !== 0 && result.code !== null)) {
        return { ...result, success: false, error: result.error || `Docker Compose restart exited with code ${result.code}` };
      }
      if (typeof options.onLaunched === 'function') await options.onLaunched(launchContext);
      const health = await this.waitForServerHealth(
        serverName,
        serverConfig.health_check_attempts || 20,
        serverConfig.health_check_interval_ms || 1000
      );
      if (!health.ok) {
        return { success: false, error: `Container restarted but Tiled is not reachable at ${health.url}: ${health.reason || `HTTP ${health.statusCode}`}`, health };
      }
      try {
        await this.activateTiledForSession(serverName);
      } catch (error) {
        return { success: false, error: `Tiled restarted, but AFL global configuration could not be updated: ${error.message}`, health };
      }
      return { ...result, health };
    }
    const stopResult = await this.stopServer(serverName);
    if (!stopResult.success) {
      log.error(`${serverName}: Stop failed during restart`);
      return stopResult;
    }
    
    log.debug(`${serverName}: Stop complete, starting server`);
    const startResult = await this.startServer(serverName, options);
    
    if (startResult.success) {
      log.info(`${serverName}: Server restarted successfully`);
    }
    
    return startResult;
  }

  async getServerStatus(serverName) {
    if (isExistingTiled(this.config[serverName])) {
      const health = await this.probeServerHealth(serverName);
      return { success: true, status: health.ok, external: true, health };
    }
    const serverConfig = this.config[serverName];
    
    if (!serverConfig) {
      log.error(`Cannot get status: ${serverName} not found in config`);
      return { success: false, error: 'Server not found' };
    }
    if (this.isDockerComposeManaged(serverConfig)) {
      if (getSshAuthentication(serverConfig) === 'password' && !this.hasSessionPassword(serverName)) {
        return {
          success: false,
          status: false,
          authenticationRequired: true,
          managementType: 'docker_compose',
          screenState: 'unknown'
        };
      }
      const management = serverConfig.tiled_management;
      const result = await this.executeDockerComposeCommand(
        serverName,
        `ps --status running --quiet ${shellQuote(management.service)}`,
        5000,
        { quiet: true }
      );
      if (!result.success) {
        return {
          success: false,
          sshDown: !!result.sshDown,
          authenticationRequired: !!result.authenticationRequired,
          managementType: 'docker_compose',
          error: result.error
        };
      }
      const running = (result.code === 0 || result.code === null) && Boolean(String(result.output || '').trim());
      return { success: true, status: running, managementType: 'docker_compose', screenState: running ? 'running' : 'missing' };
    }
    if (serverConfig.external_service) {
      return { success: true, status: true, external: true, screenState: 'external' };
    }

    log.debug(`${serverName}: Checking status on ${serverConfig.host}`);
    
    // Use the cached screen sessions if they exist for this host and are recent
    const host = serverConfig.host;
    const credentialId = this.getCredentialId(serverName);
    const cachedData = this.screenSessionCache && this.screenSessionCache[credentialId];
    const now = Date.now();
    
    if (cachedData && (now - cachedData.timestamp) < 5000) { // Cache valid for 5 seconds
      const status = cachedData.sessions.includes(serverConfig.screen_name);
      const matchingSession = cachedData.sessionDetails?.find(session => session.name === serverConfig.screen_name);
      log.debug(`${serverName}: Using cached status: ${status} (cache age: ${now - cachedData.timestamp}ms)`);
      return {
        success: true,
        status: status,
        screenState: matchingSession?.state || 'missing'
      };
    }
    
    const statusCommand = 'screen -ls';
    const result = await this.executeCommand(serverName, statusCommand, 500, { quiet: true });

    if (!result.success) {
      log.debug(`${serverName}: Failed to get status - SSH down`);
      return {
        success: false,
        sshDown: !!result.sshDown,
        authenticationRequired: !!result.authenticationRequired,
        error: result.error
      };
    }
    
    // Parse and cache all screen sessions for this host
    if (!this.screenSessionCache) {
      this.screenSessionCache = {};
    }
    
    const sessionDetails = parseScreenSessions(result.output);
    const screenSessions = sessionDetails
      .filter(session => session.state !== 'dead')
      .map(session => session.name);
    const matchingSession = sessionDetails.find(session => session.name === serverConfig.screen_name);
    
    // Cache the results
    this.screenSessionCache[credentialId] = {
      timestamp: now,
      sessions: screenSessions,
      sessionDetails
    };

    log.debug(`${serverName}: Found ${screenSessions.length} sessions on ${host}: ${screenSessions.join(', ') || '(none)'}`);
    
    const status = screenSessions.includes(serverConfig.screen_name);
    log.debug(`${serverName}: Screen "${serverConfig.screen_name}" is ${status ? 'ACTIVE' : 'INACTIVE'}`);
    
    return {
      success: true,
      status: status,
      screenState: matchingSession?.state || 'missing'
    };
  }

  // Get status for all servers on a given host in one call
  async getBatchServerStatus(host, serverName = this.getServerNameForHost(host)) {
    if (isExistingTiled(this.config[serverName])) return { success: false, error: existingTiledError };
    
    if (!serverName || this.config[serverName]?.host !== host) {
      log.error(`No server configured for host ${host}`);
      return { success: false, error: `No server configured for host ${host}` };
    }
    
    log.debug(`Batch status check for host ${host} using ${serverName}`);
    const statusCommand = 'screen -ls';
    const result = await this.executeCommand(serverName, statusCommand, 500, { quiet: true });
    
    if (!result.success) {
      log.debug(`Batch status check failed for host ${host} - SSH down`);
      return {
        success: false,
        sshDown: !!result.sshDown,
        authenticationRequired: !!result.authenticationRequired,
        error: result.error,
        host
      };
    }
    
    const sessionDetails = parseScreenSessions(result.output);
    const screenSessions = sessionDetails
      .filter(session => session.state !== 'dead')
      .map(session => session.name);
    
    // Cache the results
    const now = Date.now();
    if (!this.screenSessionCache) {
      this.screenSessionCache = {};
    }
    this.screenSessionCache[this.getCredentialId(serverName)] = {
      timestamp: now,
      sessions: screenSessions,
      sessionDetails
    };
    
    log.debug(`Host ${host}: Found ${screenSessions.length} screen sessions: ${screenSessions.join(', ') || '(none)'}`);
    
    return { success: true, host, sessions: screenSessions, sessionDetails };
  }
  
  // Group all servers by host for efficient batch checking
  getServersByHost() {
    const hostMap = {};
    
    this.getServerEntries().forEach(([serverName, serverConfig]) => {
      if (!serverConfig.active) return;
      if (serverConfig.external_service || isExistingTiled(serverConfig)) return;
      
      const host = serverConfig.host;
      if (!hostMap[host]) {
        hostMap[host] = [];
      }
      hostMap[host].push(serverName);
    });
    
    log.debug(`Servers grouped by host: ${Object.entries(hostMap).map(([h, s]) => `${h}(${s.length})`).join(', ')}`);
    
    return hostMap;
  }
  
  async getServerLog(serverName, lines = 200) {
    if (isExistingTiled(this.config[serverName])) return { success: false, error: existingTiledError };
    log.info(`Getting log for ${serverName} (last ${lines} lines)`);
    const serverConfig = this.config[serverName];
    
    if (!serverConfig) {
      log.error(`Cannot get log: ${serverName} not found in config`);
      return { success: false, error: 'Server not found' };
    }
    if (this.isDockerComposeManaged(serverConfig) && !this.hasSessionPassword(serverName)) {
      return { success: false, authenticationRequired: true, error: 'A password is required for sudo on the NAS.' };
    }
    
    const logCommand = this.isDockerComposeManaged(serverConfig)
      ? this.getSudoDockerComposeCommand(
        serverConfig,
        `logs --tail=${Number.parseInt(lines, 10) || 200} --no-color ${shellQuote(serverConfig.tiled_management.service)}`
      )
      : `tail -n ${lines} $\{HOME}/${path.join('.afl', `${serverConfig.screen_name}.screenlog`)}`;
    log.debug(`${serverName}: Log command: ${logCommand}`);
    
    const password = this.isDockerComposeManaged(serverConfig) ? this.getSessionPassword(serverName) : '';
    const result = await this.executeCommand(
      serverName,
      logCommand,
      0,
      password ? { stdin: `${password}\n` } : {}
    );
    
    if (result.success) {
      log.debug(`${serverName}: Retrieved ${result.output?.length || 0} bytes of log`);
    } else {
      log.error(`${serverName}: Failed to retrieve log`);
    }
    
    return result;
  }

  async getServerLogSize(serverName) {
    if (isExistingTiled(this.config[serverName])) return { success: false, error: existingTiledError };
    const serverConfig = this.config[serverName];
    if (!serverConfig) return { success: false, error: `Server not found: ${serverName}` };
    if (this.isDockerComposeManaged(serverConfig)) return { success: true, size: 0 };
    const relativeLogPath = `.afl/${serverConfig.screen_name}.screenlog`;
    const logPath = `"$HOME"/${shellQuote(relativeLogPath)}`;
    const result = await this.executeCommand(serverName, `wc -c < ${logPath} 2>/dev/null || printf 0`, 10000);
    if (!result.success) return result;
    const size = Number.parseInt(String(result.output || '').trim(), 10);
    return { success: true, size: Number.isSafeInteger(size) && size >= 0 ? size : 0 };
  }

  async streamServerLog(serverName, startOffset, handlers = {}) {
    if (isExistingTiled(this.config[serverName])) throw new Error(existingTiledError);
    const serverConfig = this.config[serverName];
    if (!serverConfig) throw new Error(`Server not found: ${serverName}`);
    const dockerCompose = this.isDockerComposeManaged(serverConfig);
    const relativeLogPath = `.afl/${serverConfig.screen_name}.screenlog`;
    const logPath = `"$HOME"/${shellQuote(relativeLogPath)}`;
    const hasOffset = !dockerCompose && Number.isSafeInteger(startOffset) && startOffset >= 0;
    const offset = hasOffset ? startOffset : 0;
    const command = dockerCompose
      ? this.getSudoDockerComposeCommand(
        serverConfig,
        `logs --follow --tail=0 --no-color ${shellQuote(serverConfig.tiled_management.service)}`
      )
      : (hasOffset ? `tail -c +${offset + 1} -F ${logPath}` : `tail -n 0 -F ${logPath}`);

    const { conn } = await this.connectWithAvailableKeys(serverName, 10000, {
      keepaliveInterval: 10000,
      keepaliveCountMax: 3
    });

    return new Promise((resolve, reject) => {
      let channel;
      let intentionalClose = false;
      let closed = false;
      const controller = {
        offset: hasOffset ? offset : null,
        close() {
          intentionalClose = true;
          try { channel?.close(); } catch (_) { /* Already closed. */ }
          try { conn.end(); } catch (_) { /* Already closed. */ }
        }
      };
      const reportClose = (error = null) => {
        if (closed) return;
        closed = true;
        if (!intentionalClose) handlers.onClose?.(error);
      };

      conn.on('error', error => {
        if (!intentionalClose) handlers.onError?.(error);
      });
      conn.on('close', () => reportClose());
      conn.exec(command, (error, stream) => {
        if (error) {
          conn.end();
          reject(error);
          return;
        }
        channel = stream;
        if (dockerCompose) {
          const password = this.getSessionPassword(serverName);
          if (!password) {
            conn.end();
            reject(new Error('A password is required for sudo on the NAS.'));
            return;
          }
          stream.write(`${password}\n`);
        }
        stream.setEncoding('utf8');
        stream.on('data', data => {
          if (controller.offset !== null) controller.offset += Buffer.byteLength(data, 'utf8');
          handlers.onData?.(data);
        });
        stream.on('error', streamError => handlers.onError?.(streamError));
        stream.stderr.on('data', data => {
          const message = String(data).trim();
          if (/file truncated/i.test(message)) {
            controller.offset = 0;
          } else if (message && !/has appeared; following/i.test(message)) {
            handlers.onError?.(new Error(message));
          }
        });
        stream.on('close', () => {
          conn.end();
          reportClose();
        });
        resolve(controller);
      });
    });
  }

  async joinServer(serverName) {
    if (isExistingTiled(this.config[serverName])) return { success: false, error: existingTiledError };
    log.info(`Joining server session: ${serverName}`);
    const serverConfig = this.config[serverName];
    
    if (!serverConfig) {
      log.error(`Cannot join server: ${serverName} not found in config`);
      return { success: false, error: 'Server not found' };
    }
    
    if (this.isDockerComposeManaged(serverConfig) && !this.hasSessionPassword(serverName)) {
      return { success: false, authenticationRequired: true, error: 'A password is required for sudo on the NAS.' };
    }
    const joinCommand = this.getJoinCommand(serverName);
    log.debug(`${serverName}: Join command: ${joinCommand}`);
    const password = this.isDockerComposeManaged(serverConfig) ? this.getSessionPassword(serverName) : '';
    return this.executeCommand(
      serverName,
      joinCommand,
      0,
      password ? { stdin: `${password}\n`, pty: true } : {}
    );
  }

  getServerForHost(host) {
    const entry = Object.entries(this.config).find(([, cfg]) => cfg.host === host && !isExistingTiled(cfg));
    if (!entry) {
      log.debug(`No server found for host ${host}`);
      return null;
    }
    log.debug(`Found server for host ${host}: ${entry[0]}`);
    return entry[1];
  }

  getServerNameForHost(host) {
    const entry = Object.entries(this.config).find(([, cfg]) => cfg.host === host && !isExistingTiled(cfg));
    return entry ? entry[0] : null;
  }

  async readRemoteFile(host, remotePath, serverName = this.getServerNameForHost(host), options = {}) {
    const server = this.config[serverName];
    if (!server || server.host !== host) {
      log.error(`Cannot read remote file: no server for host ${host}`);
      return { success: false, error: `No server for host ${host}` };
    }
    
    log.info(`Reading remote file ${remotePath} from ${host}`);

    let conn;
    try {
      ({ conn } = await this.connectWithAvailableKeys(serverName, 5000));
    } catch (error) {
      log.error(`Connection error reading ${remotePath} on ${host}:`, error.message);
      return { success: false, error: error.message };
    }

    return new Promise((resolve) => {
      log.debug(`SFTP connection ready for ${host}`);
      conn.sftp((err, sftp) => {
        if (err) {
          conn.end();
          log.error(`SFTP error reading ${remotePath} on ${host}:`, err.message);
          resolve({ success: false, error: err.message });
          return;
        }
        sftp.readFile(remotePath, 'utf8', (err, data) => {
          conn.end();
          if (err) {
            if (options.allowMissing && (err.code === 2 || err.code === 'ENOENT')) {
              log.debug(`Optional file ${remotePath} does not exist yet on ${host}`);
              resolve({ success: false, missing: true, error: err.message });
              return;
            }
            log.error(`Failed to read ${remotePath} on ${host}:`, err.message);
            resolve({ success: false, error: err.message });
          } else {
            log.info(`Successfully read ${remotePath} from ${host} (${data.length} bytes)`);
            resolve({ success: true, data });
          }
        });
      });
    });
  }

  async writeRemoteFile(host, remotePath, content, serverName = this.getServerNameForHost(host), options = {}) {
    const server = this.config[serverName];
    if (!server || server.host !== host) {
      log.error(`Cannot write remote file: no server for host ${host}`);
      return { success: false, error: `No server for host ${host}` };
    }
    
    log.info(`Writing remote file ${remotePath} to ${host}`);

    let conn;
    try {
      ({ conn } = await this.connectWithAvailableKeys(serverName, 5000));
    } catch (error) {
      log.error(`Connection error writing ${remotePath} on ${host}:`, error.message);
      return { success: false, error: error.message };
    }

    return new Promise((resolve) => {
      log.debug(`SFTP connection ready for ${host}`);
      conn.sftp((err, sftp) => {
        if (err) {
          conn.end();
          log.error(`SFTP error writing ${remotePath} on ${host}:`, err.message);
          resolve({ success: false, error: err.message });
          return;
        }
        const dir = path.posix.dirname(remotePath);
        const parentDir = path.posix.dirname(dir);
        const writePath = options.atomic ? `${remotePath}.tmp-${process.pid}-${Date.now()}` : remotePath;
        log.debug(`Creating directories ${parentDir} and ${dir} on ${host}`);
        sftp.mkdir(parentDir, { mode: 0o755 }, () => {
          sftp.mkdir(dir, { mode: 0o755 }, () => {
            const writeOptions = options.mode === undefined ? 'utf8' : { encoding: 'utf8', mode: options.mode };
            sftp.writeFile(writePath, content, writeOptions, (err2) => {
              if (!err2 && options.mode !== undefined) {
                // writeFile's mode only applies to new files. Restrict an
                // existing global file as well before closing the connection.
                sftp.chmod(writePath, options.mode, commit);
              } else {
                commit(err2);
              }
            });
            function commit(error) {
              if (error || !options.atomic) return finish(error);
              // OpenSSH's extension replaces an existing destination
              // atomically; ordinary SFTP rename does not on every server.
              const rename = sftp.ext_openssh_rename || sftp.rename;
              try {
                rename.call(sftp, writePath, remotePath, finish);
              } catch (error) {
                finish(error);
              }
            }
            function finish(err2) {
              if (err2 && options.atomic) {
                sftp.unlink(writePath, () => {
                  conn.end();
                  resolve({ success: false, error: err2.message });
                });
                return;
              }
              conn.end();
              if (err2) {
                log.error(`Failed to write ${remotePath} on ${host}:`, err2.message);
                resolve({ success: false, error: err2.message });
              } else {
                log.info(`Successfully wrote ${remotePath} to ${host} (${content.length} bytes)`);
                resolve({ success: true });
              }
            }
          });
        });
      });
    });
  }

  async getRemoteAflConfig(host, serverName = this.getServerNameForHost(host)) {
    const server = this.config[serverName];
    if (!server || server.host !== host) {
      log.error(`Cannot get Andon config: no server for host ${host}`);
      return { success: false, error: `No server for host ${host}` };
    }
    
    const homePath = await this.getRemoteHomePath(host, server.username, serverName);
    const remotePath = `${homePath}/.afl/configs/${ANDON_CONFIG_FILENAME}`;
    log.info(`Getting Andon config from ${host}: ${remotePath}`);
    
    const res = await this.readRemoteFile(host, remotePath, serverName, { allowMissing: true });
    if (!res.success) {
      if (res.missing) {
        log.info(`No Andon config exists yet on ${host}`);
        return { success: true, data: {} };
      }
      return res;
    }
    
    try {
      const parsed = JSON.parse(res.data);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Expected a JSON object (use {} for an empty configuration).');
      }
      const keyCount = Object.keys(parsed).length;
      log.info(`Parsed Andon config from ${host}: ${keyCount} entries`);
      return { success: true, data: parsed };
    } catch (parseError) {
      const error = `Invalid Andon configuration ${remotePath} on ${host}: ${parseError.message}`;
      log.error(error);
      return { success: false, error };
    }
  }

  async saveRemoteAflConfig(host, cfgObj, serverName = this.getServerNameForHost(host)) {
    const server = this.config[serverName];
    if (!server || server.host !== host) {
      log.error(`Cannot save Andon config: no server for host ${host}`);
      return { success: false, error: `No server for host ${host}` };
    }
    
    const homePath = await this.getRemoteHomePath(host, server.username, serverName);
    const remotePath = `${homePath}/.afl/configs/${ANDON_CONFIG_FILENAME}`;
    log.info(`Saving Andon config to ${remotePath} on ${host}`);
    
    const { driver_custom_configs, ...andonConfig } = cfgObj || {};
    const content = JSON.stringify(andonConfig, null, 2);
    
    const res = await this.writeRemoteFile(host, remotePath, content, serverName);
    if (res.success) {
      log.info(`Andon config saved successfully on ${host}`);
    }
    return res;
  }

  async updateAndonRuntimeConfig(serverName, state) {
    const serverConfig = this.config[serverName];
    if (!serverConfig) return { success: false, error: 'Server not found' };

    const host = serverConfig.host;
    const current = await this.getRemoteAflConfig(host, serverName);
    if (!current.success) return current;

    const { driver_custom_configs, ...andonConfig } = current.data || {};
    const launchers = andonConfig.launchers || {};
    const previous = launchers[serverName] || {};
    const timestamp = new Date().toISOString();
    launchers[serverName] = {
      ...previous,
      ...serverConfig,
      runtime_state: state,
      ...(state === 'running' ? { started_at: timestamp } : { stopped_at: timestamp }),
    };
    andonConfig.launchers = launchers;

    return this.saveRemoteAflConfig(host, andonConfig, serverName);
  }
}

module.exports = SSHOperations;
