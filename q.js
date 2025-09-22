/**
 * q.js — Auto mutual follow (dengan dukungan PROXY)
 *
 * - Membaca loginFarcaster.json (array/single)
 * - Tiap akun follow semua fid lain di file (hindari double-follow)
 * - Kirim LinkAdd "follow" via gRPC Hub (TLS)
 * - Mendukung HTTP/HTTPS proxy lewat ENV PROXY_URL (global-agent)
 *
 * ENV yang didukung:
 *   PROXY_URL              -> contoh: http://127.0.0.1:8080  (atau https://user:pass@proxy:port)
 *   HUB_ADDR               -> default: hub.farcaster.xyz:2283
 *   NETWORK                -> MAINNET | DEVNET (default MAINNET)
 *   PAUSE_MS               -> jeda antar follow (default 1500 ms)
 *   PAUSE_ACCT_MS          -> jeda antar akun (default 800 ms)
 *   NODE_OPTIONS=--dns-result-order=ipv4first (opsional, untuk Windows)
 *
 * Catatan:
 * - Pastikan Ed25519 signer (privatekeyFarcaster) SUDAH di-authorize untuk fid tersebut,
 *   jika tidak submitMessage akan gagal.
 */

const fs = require("fs");
const path = require("path");

/* ====== Proxy bootstrap (opsional) ====== */
const PROXY_URL = process.env.PROXY_URL
  ? String(process.env.PROXY_URL).trim()
  : "";
if (PROXY_URL) {
  // global-agent membaca env GLOBAL_AGENT_HTTP_PROXY
  process.env.GLOBAL_AGENT_HTTP_PROXY = PROXY_URL;
  // opsional: jangan override NO_PROXY kecuali perlu
  // process.env.GLOBAL_AGENT_NO_PROXY = "";

  // aktifkan patch global http/https agar melalui proxy
  // (wajib require setelah set env di atas)
  // eslint-disable-next-line import/no-extraneous-dependencies
  require("global-agent/bootstrap");

  console.log(`[proxy] Using PROXY_URL=${PROXY_URL}`);
}
/* ======================================== */

const {
  getSSLHubRpcClient,
  LinkType: HubLinkType,
} = require("@farcaster/hub-nodejs");

const {
  NobleEd25519Signer,
  FarcasterNetwork,
  makeLinkAdd,
} = require("@farcaster/core");

/* ---------- CONFIG ---------- */
const LOGIN_FILE = path.join(__dirname, "loginFarcaster.json");
const HUB_ADDR = process.env.HUB_ADDR || "hub.farcaster.xyz:2283";
const PAUSE_MS = Number(process.env.PAUSE_MS || 1500);
const PAUSE_ACCT_MS = Number(process.env.PAUSE_ACCT_MS || 800);
const NETWORK =
  String(process.env.NETWORK || "MAINNET").toUpperCase() === "DEVNET"
    ? FarcasterNetwork.DEVNET
    : FarcasterNetwork.MAINNET;
/* ---------------------------- */

/** Fallback aman untuk enum LinkType (beda versi paket bisa beda nama) */
const LINKTYPE_FOLLOW =
  (HubLinkType && (HubLinkType.FOLLOW ?? HubLinkType.LINK_TYPE_FOLLOW)) ?? 1;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function hexToBytesLoose(hex) {
  let h = String(hex || "").trim();
  if (h.startsWith("0x")) h = h.slice(2);
  if (h.length % 2 !== 0) h = "0" + h;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = parseInt(h.substr(i * 2, 2), 16);
    if (Number.isNaN(byte)) throw new Error("Invalid hex in private key");
    out[i] = byte;
  }
  return out;
}

function readAccounts() {
  if (!fs.existsSync(LOGIN_FILE)) {
    console.error("File loginFarcaster.json tidak ditemukan di folder ini.");
    process.exit(1);
  }
  const raw = fs.readFileSync(LOGIN_FILE, "utf8");
  let accounts = JSON.parse(raw);
  if (!Array.isArray(accounts)) accounts = [accounts];

  for (const a of accounts) {
    if (!a.fid) throw new Error("Setiap akun wajib punya 'fid'.");
    if (!a.privatekeyFarcaster)
      throw new Error(`Akun fid=${a.fid} tidak punya 'privatekeyFarcaster'.`);
    const pk = String(a.privatekeyFarcaster).replace(/^0x/, "");
    if (pk.length !== 64) {
      throw new Error(
        `privatekeyFarcaster akun fid=${a.fid} harus 32-byte hex (64 chars).`
      );
    }
  }
  return accounts;
}

function getSignerFromAccount(account) {
  let hex = String(account.privatekeyFarcaster).trim();
  if (hex.startsWith("0x")) hex = hex.slice(2);
  const privBytes = hexToBytesLoose(hex);
  return new NobleEd25519Signer(privBytes);
}

/** Ambil semua FID yang SUDAH di-follow (hindari double-follow) */
async function getAllFollowingFids(client, fid) {
  const out = new Set();
  let pageToken = undefined;

  while (true) {
    const res = await client.getLinksByFid(
      { fid: Number(fid), linkType: LINKTYPE_FOLLOW, pageSize: 100, pageToken },
      {}
    );
    if (res.isOk()) {
      const page = res.value;
      for (const link of page.links) out.add(String(link.targetFid));
      if (page.nextPageToken && page.nextPageToken.length > 0) {
        pageToken = page.nextPageToken;
      } else {
        break;
      }
    } else {
      throw new Error(`getLinksByFid error: ${res.error.message}`);
    }
  }
  return out;
}

/** Submit LinkAdd "follow" */
async function submitFollow(client, signer, fid, targetFid) {
  // kebanyakan versi core terbaru menerima string "follow"
  const linkAddRes = await makeLinkAdd(
    {
      fid: Number(fid),
      linkType: "follow", // jika error versi kamu lama, ganti ke: LINKTYPE_FOLLOW
      targetFid: Number(targetFid),
      network: NETWORK,
    },
    signer
  );
  if (linkAddRes.isErr()) {
    throw new Error(`makeLinkAdd error: ${linkAddRes.error.message}`);
  }

  const msg = linkAddRes.value;
  const submitRes = await client.submitMessage(msg, {});
  if (submitRes.isOk()) return true;
  throw new Error(submitRes.error?.message || "submitMessage failed");
}

/** Proses satu akun: follow semua fid lain di file */
async function runForAccount(client, account, allAccounts) {
  console.log(
    `==> Processing fid=${account.fid} profile=${account.profileWarpcast || ""}`
  );

  const signer = getSignerFromAccount(account);

  // Target = semua fid lain di file
  let targets = allAccounts
    .map((a) => String(a.fid))
    .filter((fid) => fid !== String(account.fid));
  targets = [...new Set(targets)];

  if (!targets.length) {
    console.log("  (Tidak ada target lain di file ini)");
    return;
  }

  // Ambil yang sudah di-follow
  const already = await getAllFollowingFids(client, account.fid);
  console.log(`  Already following: ${already.size} fid(s)`);

  let success = 0,
    skipped = 0,
    failed = 0;

  for (const t of targets) {
    if (already.has(String(t))) {
      skipped++;
      continue;
    }
    try {
      await submitFollow(client, signer, account.fid, t);
      success++;
      console.log(`  + followed ${t}`);
      await sleep(PAUSE_MS);
    } catch (e) {
      failed++;
      console.warn(`  ! fail ${t}: ${e.message}`);
      await sleep(600);
    }
  }

  console.log(
    `==> Done fid=${account.fid} | success=${success}, skipped=${skipped}, failed=${failed}`
  );
}

async function main() {
  const accounts = readAccounts();

  const client = getSSLHubRpcClient(HUB_ADDR);

  // Cek koneksi Hub dulu; kalau gagal, hentikan biar tidak spam
  const info = await client.getInfo({});
  if (info.isOk()) {
    console.log(
      `Connected to Hub: ${HUB_ADDR} | hubNetwork=${info.value.network} (scriptNetwork=${NETWORK})`
    );
  } else {
    console.error(`Hub not reachable: ${info.error.message}`);
    console.error(
      "Tips: set PROXY_URL=http(s)://host:port  atau perbaiki DNS (1.1.1.1/8.8.8.8), lalu coba lagi."
    );
    client.close();
    process.exit(1);
  }

  for (const acct of accounts) {
    try {
      await runForAccount(client, acct, accounts);
    } catch (e) {
      console.error(`Error on fid=${acct.fid}:`, e.message);
    }
    await sleep(PAUSE_ACCT_MS);
  }

  client.close();
  console.log("All done.");
}

main().catch((e) => {
  console.error("Fatal:", e);
});
