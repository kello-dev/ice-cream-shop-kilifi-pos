const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function createVerifiedSqliteBackup({
  dbPath,
  backupDir,
  label = 'pre-upgrade',
  now = new Date(),
} = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error(`SQLite database not found for backup: ${dbPath || '(empty)'}`);
  }
  if (!backupDir) {
    throw new Error('Backup directory is required.');
  }

  fs.mkdirSync(backupDir, { recursive: true });
  const safeTs = now.toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(4).toString('hex');
  const safeLabel = String(label || 'pre-upgrade').replace(/[^a-zA-Z0-9_-]/g, '-');
  const filename = `kilifi-pos-${safeLabel}-${safeTs}-${suffix}.sqlite`;
  const backupPath = path.join(backupDir, filename);

  if (fs.existsSync(backupPath)) {
    throw new Error(`Refusing to overwrite existing backup file: ${backupPath}`);
  }

  const escapedDest = backupPath.replace(/'/g, "''");
  let sourceDb = null;
  let verifyDb = null;

  try {
    sourceDb = new DatabaseSync(dbPath);
    sourceDb.exec('PRAGMA busy_timeout = 5000;');
    // VACUUM INTO atomically checkpoints committed WAL frames and writes a clean standalone SQLite file
    sourceDb.exec(`VACUUM INTO '${escapedDest}'`);
    sourceDb.close();
    sourceDb = null;

    if (!fs.existsSync(backupPath)) {
      throw new Error('Backup file was not created.');
    }
    const stat = fs.statSync(backupPath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error('Backup file is empty.');
    }

    verifyDb = new DatabaseSync(backupPath, { readOnly: true });
    const checkRow = verifyDb.prepare('PRAGMA integrity_check').get();
    verifyDb.close();
    verifyDb = null;

    if (!checkRow || String(checkRow.integrity_check).toLowerCase() !== 'ok') {
      throw new Error(
        `SQLite backup integrity_check failed: ${checkRow ? JSON.stringify(checkRow) : 'no result'}`
      );
    }

    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(backupPath));
    const sha256 = hash.digest('hex');

    fs.writeFileSync(`${backupPath}.sha256`, `${sha256}  ${filename}\n`, { flag: 'wx' });

    return {
      backupPath,
      sizeBytes: stat.size,
      integrityCheck: 'ok',
      sha256,
    };
  } catch (err) {
    if (sourceDb) {
      try { sourceDb.close(); } catch {}
    }
    if (verifyDb) {
      try { verifyDb.close(); } catch {}
    }
    try {
      if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { force: true });
      if (fs.existsSync(`${backupPath}.sha256`)) fs.rmSync(`${backupPath}.sha256`, { force: true });
    } catch {}
    throw err;
  }
}

module.exports = {
  createVerifiedSqliteBackup,
};
