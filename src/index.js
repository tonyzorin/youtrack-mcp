#!/usr/bin/env node

import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { basename, delimiter, dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const IS_WINDOWS = process.platform === 'win32';
const REQUIREMENTS_STAMP = '.requirements-sha256';
const BUILD_DIR_INFIX = '.tmp-';
const STALE_BUILD_MS = 60 * 60 * 1000;
// stdout сервера — канал протокола MCP: установщики пишут в stderr родителя.
const INSTALLER_STDIO = ['ignore', 2, 2];
const INSTALLER_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'TMP', 'TEMP', 'TMPDIR',
  'LANG', 'LC_ALL', 'XDG_CACHE_HOME', 'LOCALAPPDATA', 'UV_CACHE_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE',
]);

/**
 * Node-обёртка над Python-сервером YouTrack MCP для запуска через npm/npx.
 *
 * Сервер запускается интерпретатором собственного окружения пакета, а не `python3` из PATH:
 * чужой Python не обязан содержать совместимый `mcp`. Окружение собирается один раз на версию
 * пакета и набор зависимостей в кэше пользователя. Всё, кроме протокола MCP, пишется в stderr.
 */
class YouTrackMCPServer {
  constructor() {
    this.serverPath = findServerPath();
    this.requirementsPath = join(dirname(this.serverPath), 'requirements.txt');
  }

  /**
   * Запустить сервер; промис завершается вместе с его процессом.
   * @param {string[]} args - аргументы Python-серверу
   * @returns {Promise<void>}
   */
  async start(args = [], options = {}) {
    validateEnvironment();
    const python = await ensurePythonEnv(this.requirementsPath);
    console.error(`📍 Using Python: ${python}`);
    console.error(`📍 Server path: ${this.serverPath}`);
    return runServer(python, [this.serverPath, ...args], options);
  }

  getInfo() {
    return {
      name: 'YouTrack MCP Server',
      version: packageVersion(),
      description: 'A Model Context Protocol server for JetBrains YouTrack',
      serverPath: this.serverPath,
      pythonEnv: pythonEnvDir(this.requirementsPath),
      homepage: 'https://github.com/windbit/agentek-youtrack-mcp'
    };
  }
}

function findServerPath() {
  const candidates = [
    join(__dirname, '..', 'main.py'),           // из src/
    join(__dirname, '..', 'python', 'main.py'), // из python/
    join(__dirname, 'main.py')
  ];
  const found = candidates.find((path) => existsSync(path));
  if (!found) {
    throw new Error('YouTrack MCP server main.py not found');
  }
  return found;
}

function packageVersion() {
  // package.json лежит уровнем выше и в src/, и в dist/
  return JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).version;
}

function validateEnvironment() {
  const missing = ['YOUTRACK_URL', 'YOUTRACK_API_TOKEN'].filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error('⚠️  Warning: Missing environment variables:', missing.join(', '));
  }
}

/**
 * Путь к интерпретатору окружения пакета; собирает окружение, если его ещё нет.
 * Сборка идёт во временный каталог и переименовывается целиком:
 * параллельный запуск или прерванная установка не оставляют полусобранного окружения.
 */
async function ensurePythonEnv(requirementsPath) {
  const envDir = pythonEnvDir(requirementsPath);
  const python = venvPython(envDir);
  if (existsSync(join(envDir, REQUIREMENTS_STAMP))) {
    return python;
  }

  console.error(`📦 Creating Python environment: ${envDir}`);
  mkdirSync(dirname(envDir), { recursive: true, mode: 0o700 });
  removeStaleBuilds(envDir);
  const buildDir = mkdtempSync(`${envDir}${BUILD_DIR_INFIX}`);
  try {
    await installPythonEnv(buildDir, requirementsPath);
    writeFileSync(join(buildDir, REQUIREMENTS_STAMP), requirementsHash(requirementsPath));
    // Не заменяем непустой каталог: из него уже может работать соседний процесс.
    renameSync(buildDir, envDir);
  } catch (error) {
    rmSync(buildDir, { recursive: true, force: true });
    if (existsSync(join(envDir, REQUIREMENTS_STAMP))) {
      return python; // соседний запуск собрал окружение первым
    }
    throw error;
  }
  return python;
}

// Сборка, прерванная клиентом по таймауту, оставляет каталог: свежие не трогаем — их ещё может достраивать соседний запуск.
function removeStaleBuilds(envDir) {
  const prefix = `${basename(envDir)}${BUILD_DIR_INFIX}`;
  const parent = dirname(envDir);
  for (const entry of readdirSync(parent)) {
    const path = join(parent, entry);
    const stat = entry.startsWith(prefix) ? statSync(path, { throwIfNoEntry: false }) : undefined;
    if (stat && Date.now() - stat.mtimeMs > STALE_BUILD_MS) {
      rmSync(path, { recursive: true, force: true });
    }
  }
}

function pythonEnvDir(requirementsPath) {
  const cacheRoot = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  const key = `${packageVersion()}-${requirementsHash(requirementsPath).slice(0, 12)}`;
  return join(cacheRoot, 'agentek-youtrack-mcp', key);
}

function requirementsHash(requirementsPath) {
  return createHash('sha256').update(readFileSync(requirementsPath)).digest('hex');
}

function venvPython(envDir) {
  return IS_WINDOWS ? join(envDir, 'Scripts', 'python.exe') : join(envDir, 'bin', 'python');
}

// Установщик запускается из каталога кэша: проект в текущей папке (pyproject.toml, .python-version)
// не должен влиять на выбор Python и зависимости.
async function installPythonEnv(envDir, requirementsPath) {
  const cwd = dirname(envDir);
  const pipArgs = ['--quiet', '--only-binary=:all:', '-r', requirementsPath];
  if (findOnPath('uv')) {
    await run({ command: 'uv', args: ['venv', '--quiet', envDir], cwd });
    await run({ command: 'uv', args: ['pip', 'install', '--python', venvPython(envDir), ...pipArgs], cwd });
    return;
  }
  const basePython = findOnPath('python3') ? 'python3' : 'python';
  await run({ command: basePython, args: ['-m', 'venv', envDir], cwd });
  await run({
    command: venvPython(envDir),
    args: ['-m', 'pip', 'install', '--disable-pip-version-check', ...pipArgs],
    cwd,
  });
}

function findOnPath(command) {
  const names = IS_WINDOWS ? [`${command}.exe`, `${command}.cmd`, command] : [command];
  const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  return dirs.some((dir) => names.some((name) => existsSync(join(dir, name))));
}

function run({ command, args, cwd }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => INSTALLER_ENV_KEYS.has(key.toUpperCase())));
  return runChild(spawn(command, args, { cwd, env, stdio: INSTALLER_STDIO }), command);
}

function runServer(python, args, options) {
  return runChild(spawn(python, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdio: options.stdio ?? 'inherit',
  }), 'YouTrack MCP server');
}

function runChild(child, name) {
  return new Promise((resolve, reject) => {
    const interrupt = () => child.kill('SIGINT');
    const terminate = () => child.kill('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${name} exited with ${signal ?? `code ${code}`}`));
      }
    });
  });
}

export default YouTrackMCPServer;
