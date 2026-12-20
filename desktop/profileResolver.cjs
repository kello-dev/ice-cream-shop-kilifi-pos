const fs = require('node:fs');
const path = require('node:path');

const POINTER_FILENAME = 'active-profile.json';

function extractCliUserDataDir(argv = []) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg.startsWith('--user-data-dir=')) {
      const val = arg.slice('--user-data-dir='.length).trim().replace(/^"(.*)"$/, '$1');
      if (val) return path.resolve(val);
    } else if (arg === '--user-data-dir' && i + 1 < argv.length) {
      const val = String(argv[i + 1] || '').trim().replace(/^"(.*)"$/, '$1');
      if (val) return path.resolve(val);
    }
  }
  return null;
}

function readExistingProfilePointer(defaultUserDataDir) {
  try {
    const pointerPath = path.join(defaultUserDataDir, POINTER_FILENAME);
    if (!fs.existsSync(pointerPath)) {
      return { userDataDir: null, status: 'none' };
    }
    const parsed = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    if (!parsed || typeof parsed.userDataDir !== 'string' || !parsed.userDataDir.trim()) {
      return { userDataDir: null, status: 'malformed' };
    }
    const targetDir = path.resolve(parsed.userDataDir.trim());
    // Only honor pointer if the existing profile and its SQLite database actually exist
    if (fs.existsSync(path.join(targetDir, 'kilifi-pos.sqlite'))) {
      return { userDataDir: targetDir, status: 'valid' };
    }
    return { userDataDir: null, status: 'missing-target' };
  } catch {
    return { userDataDir: null, status: 'malformed' };
  }
}

function persistProfilePointerIfExisting(defaultUserDataDir, targetUserDataDir) {
  try {
    if (!defaultUserDataDir || !targetUserDataDir) return false;
    const resolvedDefault = path.resolve(defaultUserDataDir);
    const resolvedTarget = path.resolve(targetUserDataDir);
    if (resolvedDefault === resolvedTarget) return false;
    // Never create a pointer for a non-existent/uninitialized directory
    if (!fs.existsSync(path.join(resolvedTarget, 'kilifi-pos.sqlite'))) {
      return false;
    }
    fs.mkdirSync(resolvedDefault, { recursive: true });
    fs.writeFileSync(
      path.join(resolvedDefault, POINTER_FILENAME),
      JSON.stringify(
        {
          userDataDir: resolvedTarget,
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      )
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the desktop userData directory deterministically without migrating or creating profiles:
 * 1. Explicit KILIFI_USER_DATA_DIR env var
 * 2. Explicit --user-data-dir CLI argument (persisting pointer only if SQLite DB already exists)
 * 3. Acceptance profile isolation directory
 * 4. Existing active-profile.json pointer (for Start Menu / updater restarts without CLI args)
 * 5. Default Electron userData directory
 */
function resolveDesktopUserDataDir({
  env = process.env,
  argv = process.argv,
  defaultUserDataDir,
  acceptanceProfile = null,
  localAppDataDir = env.LOCALAPPDATA || '',
} = {}) {
  const disablePointer = env.KILIFI_DISABLE_PROFILE_POINTER === '1';

  if (env.KILIFI_USER_DATA_DIR && env.KILIFI_USER_DATA_DIR.trim()) {
    return {
      userDataDir: path.resolve(env.KILIFI_USER_DATA_DIR.trim()),
      source: 'env',
    };
  }

  const cliDir = extractCliUserDataDir(argv);
  if (cliDir) {
    if (!disablePointer && !acceptanceProfile && !env.KILIFI_TEST_UPDATE_FEED_URL) {
      persistProfilePointerIfExisting(defaultUserDataDir, cliDir);
    }
    return {
      userDataDir: cliDir,
      source: 'cli',
    };
  }

  if (acceptanceProfile && acceptanceProfile.userDataDirName && localAppDataDir) {
    const isolatedUserData = path.join(localAppDataDir, acceptanceProfile.userDataDirName);
    return {
      userDataDir: isolatedUserData,
      source: 'acceptance-profile',
    };
  }

  if (!disablePointer && defaultUserDataDir) {
    const pointerResult = readExistingProfilePointer(defaultUserDataDir);
    if (pointerResult.userDataDir) {
      return {
        userDataDir: pointerResult.userDataDir,
        source: 'profile-pointer',
        pointerStatus: pointerResult.status,
      };
    }
    return {
      userDataDir: path.resolve(defaultUserDataDir),
      source: 'default',
      pointerStatus: pointerResult.status,
    };
  }

  return {
    userDataDir: defaultUserDataDir ? path.resolve(defaultUserDataDir) : '',
    source: 'default',
    pointerStatus: 'none',
  };
}

function discoverExistingSqliteProfiles({ appDataDir = '', localAppDataDir = '' } = {}) {
  const candidates = [];
  const seen = new Set();

  function addIfExists(dirPath, kind) {
    if (!dirPath) return;
    const resolvedDir = path.resolve(dirPath);
    const key = resolvedDir.toLowerCase();
    if (seen.has(key)) return;
    const dbPath = path.join(resolvedDir, 'kilifi-pos.sqlite');
    if (fs.existsSync(dbPath)) {
      seen.add(key);
      candidates.push({ profileDir: resolvedDir, dbPath, kind });
    }
  }

  if (appDataDir) {
    addIfExists(path.join(appDataDir, 'kilifi-pos-desktop'), 'default');
    addIfExists(path.join(appDataDir, 'Ice Cream Shop Kilifi POS'), 'legacy-product-dir');
  }

  if (localAppDataDir && fs.existsSync(localAppDataDir)) {
    try {
      const entries = fs.readdirSync(localAppDataDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (/^KilifiPOS-/i.test(entry.name)) {
          addIfExists(path.join(localAppDataDir, entry.name), 'local-appdata-profile');
        }
      }
    } catch {
      // Ignore unreadable localAppDataDir enumeration errors
    }
  }

  return candidates;
}

module.exports = {
  POINTER_FILENAME,
  discoverExistingSqliteProfiles,
  extractCliUserDataDir,
  persistProfilePointerIfExisting,
  readExistingProfilePointer,
  resolveDesktopUserDataDir,
};
