#!/usr/bin/env node
/**
 * Post-deployment smoke check for ICE CREAM SHOP KILIFI POS.
 * Verifies /api/health, /index.html, /version.json, /sw.js,
 * /sw-precache-manifest.json, and all listed JS/CSS chunks return HTTP 200
 * with expected Content-Type and Cache-Control headers.
 *
 * Options:
 *   --min-built-at=<ISO>   Wait until /version.json builtAt >= ISO (up to --wait-ms, default 360000ms)
 *   --wait-ms=<ms>         Max wait time when --min-built-at is specified
 *
 * Usage:
 *   node scripts/verify-pos-deploy.mjs [baseUrl] [--min-built-at=...]
 */

const args = process.argv.slice(2);
const baseArg = args.find((a) => !a.startsWith('--'));
const minBuiltAtArg = args.find((a) => a.startsWith('--min-built-at='))?.slice('--min-built-at='.length);
const waitMsArg = Number(args.find((a) => a.startsWith('--wait-ms='))?.slice('--wait-ms='.length) || 360000);

const baseUrl = (baseArg || process.env.POS_BASE_URL || 'https://ice-cream-shop-kilifi-pos.onrender.com').replace(/\/+$/, '');

async function fetchWithTimeout(url, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal, redirect: 'follow', cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

async function waitForFreshVersion(minBuiltAtIso, maxWaitMs) {
  const minMs = Date.parse(minBuiltAtIso);
  if (!Number.isFinite(minMs)) throw new Error(`Invalid --min-built-at timestamp: ${minBuiltAtIso}`);
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() <= deadline) {
    try {
      const res = await fetchWithTimeout(`${baseUrl}/version.json`, 15000);
      if (res.ok) {
        const data = await res.json();
        const builtMs = data?.builtAt ? Date.parse(data.builtAt) : NaN;
        if (Number.isFinite(builtMs) && builtMs >= minMs) {
          console.log(`Fresh deployment detected: version=${data.version}, builtAt=${data.builtAt}`);
          return;
        }
        console.log(`Waiting for new deployment (current builtAt=${data?.builtAt || 'none'}, target>=${minBuiltAtIso})...`);
      }
    } catch {
      console.log('Waiting for service to finish restarting...');
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  throw new Error(`Timed out waiting for /version.json builtAt >= ${minBuiltAtIso}`);
}

async function main() {
  console.log(`Verifying POS deployment at ${baseUrl}`);

  if (minBuiltAtArg) {
    await waitForFreshVersion(minBuiltAtArg, waitMsArg);
  }

  const healthRes = await fetchWithTimeout(`${baseUrl}/api/health`);
  if (!healthRes.ok) throw new Error(`/api/health returned HTTP ${healthRes.status}`);
  const health = await healthRes.json();
  if (health?.status !== 'ok') throw new Error(`/api/health unexpected payload: ${JSON.stringify(health)}`);
  console.log(`PASS /api/health (200)`);

  const indexRes = await fetchWithTimeout(`${baseUrl}/index.html`, 20000);
  if (!indexRes.ok) throw new Error(`/index.html returned HTTP ${indexRes.status}`);
  const indexCt = indexRes.headers.get('content-type') || '';
  if (!indexCt.includes('text/html')) throw new Error(`/index.html unexpected content-type: ${indexCt}`);
  const indexHtml = await indexRes.text();
  console.log(`PASS /index.html (200, ${indexHtml.length} bytes)`);

  const versionRes = await fetchWithTimeout(`${baseUrl}/version.json`);
  if (!versionRes.ok) throw new Error(`/version.json returned HTTP ${versionRes.status}`);
  const versionCc = versionRes.headers.get('cache-control') || '';
  if (!versionCc.includes('no-store')) throw new Error(`/version.json missing no-store Cache-Control: ${versionCc}`);
  const versionJson = await versionRes.json();
  if (!versionJson?.version || !versionJson?.entryScript) {
    throw new Error(`/version.json missing version or entryScript: ${JSON.stringify(versionJson)}`);
  }
  if (!indexHtml.includes(versionJson.entryScript)) {
    throw new Error(`/index.html does not reference /version.json entryScript ${versionJson.entryScript}`);
  }
  console.log(`PASS /version.json (200, version=${versionJson.version}, entry=${versionJson.entryScript})`);

  const swRes = await fetchWithTimeout(`${baseUrl}/sw.js`);
  if (!swRes.ok) throw new Error(`/sw.js returned HTTP ${swRes.status}`);
  const swCc = swRes.headers.get('cache-control') || '';
  if (!swCc.includes('no-store')) throw new Error(`/sw.js missing no-store Cache-Control: ${swCc}`);
  console.log(`PASS /sw.js (200)`);

  const manifestRes = await fetchWithTimeout(`${baseUrl}/sw-precache-manifest.json`);
  if (!manifestRes.ok) throw new Error(`/sw-precache-manifest.json returned HTTP ${manifestRes.status}`);
  const assets = await manifestRes.json();
  if (!Array.isArray(assets) || assets.length === 0) {
    throw new Error(`/sw-precache-manifest.json is empty or invalid`);
  }

  for (const assetPath of assets) {
    const assetRes = await fetchWithTimeout(`${baseUrl}${assetPath}`);
    if (!assetRes.ok) throw new Error(`Asset ${assetPath} returned HTTP ${assetRes.status}`);
    const ct = assetRes.headers.get('content-type') || '';
    if (assetPath.endsWith('.js') && !ct.includes('javascript')) {
      throw new Error(`JS asset ${assetPath} has unexpected Content-Type: ${ct}`);
    }
    if (assetPath.endsWith('.css') && !ct.includes('text/css')) {
      throw new Error(`CSS asset ${assetPath} has unexpected Content-Type: ${ct}`);
    }
    await assetRes.arrayBuffer();
  }
  console.log(`PASS all ${assets.length} precache manifest assets returned 200 with valid MIME types`);
}

main().catch((err) => {
  console.error('DEPLOY_SMOKE_FAILED:', err?.message || err);
  process.exit(1);
});
