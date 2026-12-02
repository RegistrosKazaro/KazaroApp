// server/src/routes/auth.js  ← REEMPLAZA el archivo actual
import express from "express";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import argon2 from "argon2";
import { env } from "../utils/env.js";
import { db, getUserById, getUserRoles, listServicesByUser, updateUserPasswordHash, registrarActividad } from "../db.js";
import { getUserForLoginWithEmpresa, getEmpresaIdForUser } from "../db_multiempresa_patch.js";
import { getEmpresaBySlug, listEmpresas } from "../utils/empresa.js";
import { signToken } from "../middleware/auth.js";
import { sendMail } from "../utils/mailer.js";
import { generateSecret, verifyToken, generateQR } from "../utils/totp.js";
import rateLimit from "express-rate-limit";

const router = express.Router();
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiados intentos de login. Esperá unos minutos e intentá de nuevo." },
});

function normalizeBool(v) {
  const s = String(v ?? "1").trim().toLowerCase();
  return !["0","false","no","inactivo","deshabilitado","disabled"].includes(s);
}

const IS_HTTPS = /^https:\/\//i.test(String(env.APP_BASE_URL || ""));

async function verifyPassword(inputPassword, userRow) {
  const pass = String(inputPassword ?? "");
  if (!pass) return { ok: false, reason: "empty" };

  const hash  = typeof userRow?.password_hash === "string" ? userRow.password_hash.trim() : "";
  const plain = typeof userRow?.password_plain === "string" ? userRow.password_plain : "";

  if (hash) {
    const lower = hash.toLowerCase();

    if (lower.startsWith("$argon2")) {
      try {
        if (await argon2.verify(hash, pass)) return { ok: true, algorithm: "argon2" };
      } catch (e) { console.warn("[auth] argon2:", e?.message); }
      return { ok: false, algorithm: "argon2" };
    }

    if (lower.startsWith("$2a$") || lower.startsWith("$2b$") || lower.startsWith("$2y$")) {
      try {
        if (await bcrypt.compare(pass, hash)) return { ok: true, algorithm: "bcrypt" };
      } catch (e) { console.warn("[auth] bcrypt:", e?.message); }
      return { ok: false, algorithm: "bcrypt" };
    }

    try {
      const { createHash } = await import("crypto");
      if (/^[a-f0-9]{32}$/i.test(hash)) {
        const d = createHash("md5").update(pass).digest("hex");
        if (d.toLowerCase() === lower) return { ok: true, algorithm: "md5", needsUpgrade: true };
      }
      if (/^[a-f0-9]{40}$/i.test(hash)) {
        const d = createHash("sha1").update(pass).digest("hex");
        if (d.toLowerCase() === lower) return { ok: true, algorithm: "sha1", needsUpgrade: true };
      }
    } catch (e) { console.warn("[auth] legacy hash:", e?.message); }

    return { ok: false, reason: "unknown-hash" };
  }

  if (plain) {
    return plain === pass
      ? { ok: true, algorithm: "plain", needsUpgrade: true }
      : { ok: false, algorithm: "plain" };
  }

  return { ok: false };
}

function setSessionCookies(res, token) {
  const opts = {
    httpOnly: true,
    sameSite: IS_HTTPS ? "none" : "lax",
    secure: IS_HTTPS,
    maxAge: 12 * 60 * 60 * 1000,
    path: "/",
  };
  res.cookie("token", token, opts);
  res.cookie("sid",   token, opts);
}

function readSession(req) {
  if (!env.JWT_SECRET) return null;
  const raw =
    req.cookies?.sid ||
    req.cookies?.token ||
    (req.headers.authorization || "").replace(/^Bearer\s+/i, "") ||
    null;
  if (!raw) return null;
  try { return jwt.verify(raw, env.JWT_SECRET); }
  catch { return null; }
}

async function migrateLegacyPassword(userId, password) {
  try {
    const newHash = await argon2.hash(password, { type: argon2.argon2id });
    updateUserPasswordHash(userId, newHash);
    console.log(`[auth] hash migrado a Argon2 para usuario ${userId}`);
  } catch (e) {
    console.error("[auth] No se pudo migrar hash:", e?.message);
  }
}

// ─── GET /auth/empresas ───────────────────────────────────────
// Devuelve la lista de empresas activas para el selector del frontend
router.get("/empresas", (_req, res) => {
  try {
    return res.json({ ok: true, empresas: listEmpresas() });
  } catch {
    return res.status(500).json({ ok: false, error: "No se pudieron cargar las empresas" });
  }
});

// ─── GET /auth/me ─────────────────────────────────────────────
router.get("/me", (req, res) => {
  const sess = readSession(req);
  if (!sess?.uid) return res.status(401).json({ ok: false });

  const user = getUserById(sess.uid);
  if (!user) return res.status(401).json({ ok: false });

  const roles    = getUserRoles(user.id);
  const services = listServicesByUser(user.id);
  const empresaId   = sess.eid ?? getEmpresaIdForUser(user.id) ?? null;
  const empresaSlug = empresaId
    ? (listEmpresas().find((e) => e.id === empresaId)?.slug ?? null)
    : null;
  const empresaNombre = empresaId
    ? (listEmpresas().find((e) => e.id === empresaId)?.nombre ?? null)
    : null;

  return res.json({
    ok: true,
    user: {
      id: user.id,
      username: user.username ?? null,
      email: user.email ?? null,
      roles,
      services,
      empresaId,
      empresaSlug,
      empresaNombre,
    },
  });
});

// ─── POST /auth/login ─────────────────────────────────────────
// Body: { username, password, empresaSlug }
// empresaSlug es opcional; si no se envía usa "kazaro" (retrocompatible)
router.post("/login", loginLimiter, async (req, res) => {
  try {
    const username = String(
      req.body?.username ?? req.body?.user ?? req.body?.email ?? ""
    ).trim();
    const password    = String(req.body?.password ?? "");
    const empresaSlug = String(req.body?.empresaSlug ?? "kazaro").toLowerCase().trim() || "kazaro";

    if (!username || !password) {
      return res.status(400).json({ ok: false, error: "Faltan credenciales" });
    }

    const empresa = getEmpresaBySlug(empresaSlug);
    if (!empresa) {
      return res.status(400).json({ ok: false, error: "Empresa no válida" });
    }

    console.log(`[auth/login] intento: ${username} | empresa: ${empresa.slug}`);
    // Los intentos fallidos también: sirven para ver si alguien prueba claves ajenas.
    res.on("finish", () => registrarActividad({
      empresaId: empresa.id, empleadoId: res.statusCode === 200 ? res.locals.empleadoId ?? null : null,
      usuario: username, metodo: "POST", ruta: "/auth/login", estado: res.statusCode, ip: req.ip,
    }));

    const row = getUserForLoginWithEmpresa(username, empresa.id);
    if (!row) {
      console.log(`[auth/login] usuario no encontrado en ${empresa.slug}:`, username);
      return res.status(401).json({ ok: false, error: "Usuario o contraseña inválidos" });
    }

    if (!normalizeBool(row.is_active)) {
      return res.status(401).json({ ok: false, error: "Usuario inactivo" });
    }

    const verification = await verifyPassword(password, row);
    if (!verification?.ok) {
      return res.status(401).json({ ok: false, error: "Usuario o contraseña inválidos" });
    }
    if (verification.needsUpgrade) {
      await migrateLegacyPassword(row.id, password);
    }
    const twofa = db.prepare(`SELECT totp_secret, totp_enabled FROM Empleados WHERE EmpleadosID = ?`).get(row.id);
    if (twofa?.totp_enabled && twofa?.totp_secret) {
      const code = String(req.body?.totp ?? "").trim();
      if (!code) {
        return res.status(401).json({ ok: false, twofaRequired: true, error: "Ingresá el código de verificación" });
      }
      if (!verifyToken(code, twofa.totp_secret)) {
        return res.status(401).json({ ok: false, twofaRequired: true, error: "Código de verificación inválido" });
      }
    }
    res.locals.empleadoId = row.id;
    const token = signToken(row.id, empresa.id);
    setSessionCookies(res, token);

    const roles    = getUserRoles(row.id);
    const services = listServicesByUser(row.id);

    console.log(`[auth/login] OK: ${row.username} | empresa: ${empresa.slug}`);

    return res.json({
      ok: true,
      user: {
        id: row.id,
        username: row.username ?? null,
        email: row.email ?? null,
        roles,
        services,
        empresaId:     empresa.id,
        empresaSlug:   empresa.slug,
        empresaNombre: empresa.nombre,
      },
      devToken: env.NODE_ENV === "development" ? token : undefined,
    });
  } catch (e) {
    console.error("[auth/login] error:", e?.message || e);
    return res.status(500).json({ ok: false, error: "Login error" });
  }
});

// ─── POST /auth/logout ────────────────────────────────────────
router.post("/logout", (req, res) => {
  try {
    res.clearCookie("sid",   { path: "/" });
    res.clearCookie("token", { path: "/" });
  } catch {}
  return res.json({ ok: true });
});
router.post("/forgot-password", loginLimiter, async (req, res) => {
  try {
    const username = String(req.body?.username ?? "").trim();
    const empresaSlug = String(req.body?.empresaSlug ?? "kazaro").toLowerCase().trim() || "kazaro";
    // Respuesta SIEMPRE igual (no revelar si el usuario existe)
    const generic = { ok: true, message: "Si el usuario existe, te enviamos un email con instrucciones." };
    if (!username) return res.json(generic);

    const empresa = getEmpresaBySlug(empresaSlug);
    if (!empresa) return res.json(generic);

    const row = getUserForLoginWithEmpresa(username, empresa.id);
    if (!row || !row.email) return res.json(generic);

    const { randomBytes, createHash } = await import("crypto");
    const token = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1 hora

    db.prepare(`INSERT INTO password_resets (empleado_id, token_hash, expires_at) VALUES (?, ?, ?)`)
      .run(row.id, tokenHash, expiresAt);

    const base = String(env.APP_BASE_URL || "https://insumos.kazaro.com.ar").replace(/\/$/, "");
    const link = `${base}/reset-password?token=${token}&empresa=${empresa.slug}`;

    await sendMail({
      to: row.email,
      subject: "Restablecer tu contraseña — KazaroApp",
      text: `Recibimos una solicitud para restablecer tu contraseña.\n\nEntrá a este enlace (válido por 1 hora):\n${link}\n\nSi no fuiste vos, ignorá este mensaje.`,
      entityType: "password_reset",
      entityId: String(row.id),
      empresaId: empresa.id,
      overrideTo: true,
      cc: "",
      bcc: "",
    });

    return res.json(generic);
  } catch (e) {
    console.error("[auth/forgot-password] error:", e?.message || e);
    return res.json({ ok: true, message: "Si el usuario existe, te enviamos un email con instrucciones." });
  }
});
router.post("/reset-password", loginLimiter, async (req, res) => {
  try {
    const token = String(req.body?.token ?? "").trim();
    const password = String(req.body?.password ?? "");
    if (!token || !password) return res.status(400).json({ ok: false, error: "Faltan datos" });
    if (password.length < 6) return res.status(400).json({ ok: false, error: "La contraseña debe tener al menos 6 caracteres" });

    const { createHash } = await import("crypto");
    const tokenHash = createHash("sha256").update(token).digest("hex");

    const row = db.prepare(`
      SELECT id, empleado_id, expires_at, used_at
      FROM password_resets
      WHERE token_hash = ?
      LIMIT 1
    `).get(tokenHash);

    if (!row) return res.status(400).json({ ok: false, error: "Enlace inválido" });
    if (row.used_at) return res.status(400).json({ ok: false, error: "Este enlace ya fue usado" });
    if (new Date(row.expires_at).getTime() < Date.now()) {
      return res.status(400).json({ ok: false, error: "El enlace expiró. Pedí uno nuevo." });
    }

    const newHash = await argon2.hash(password, { type: argon2.argon2id });
    const ok = updateUserPasswordHash(row.empleado_id, newHash);
    if (!ok) return res.status(500).json({ ok: false, error: "No se pudo actualizar la contraseña" });

    db.prepare(`UPDATE password_resets SET used_at = datetime('now') WHERE id = ?`).run(row.id);

    return res.json({ ok: true, message: "Contraseña actualizada. Ya podés iniciar sesión." });
  } catch (e) {
    console.error("[auth/reset-password] error:", e?.message || e);
    return res.status(500).json({ ok: false, error: "Error al restablecer la contraseña" });
  }
});
// ===== 2FA: iniciar activación (genera secreto + QR) =====
router.post("/2fa/setup", async (req, res) => {
  try {
    const sess = readSession(req);
    if (!sess?.uid) return res.status(401).json({ ok: false, error: "No autenticado" });
    const user = getUserById(sess.uid);
    if (!user) return res.status(401).json({ ok: false, error: "No autenticado" });

    const secret = generateSecret();
    db.prepare(`UPDATE Empleados SET totp_secret = ? WHERE EmpleadosID = ?`).run(secret, user.id);
    const qr = await generateQR(secret, user.username || user.email || `user-${user.id}`);
    return res.json({ ok: true, qr, secret });
  } catch (e) {
    console.error("[auth/2fa/setup]", e?.message || e);
    return res.status(500).json({ ok: false, error: "No se pudo iniciar 2FA" });
  }
});

// ===== 2FA: confirmar activación (valida primer código) =====
router.post("/2fa/enable", async (req, res) => {
  try {
    const sess = readSession(req);
    if (!sess?.uid) return res.status(401).json({ ok: false, error: "No autenticado" });
    const token = String(req.body?.token ?? "").trim();
    if (!token) return res.status(400).json({ ok: false, error: "Código requerido" });

    const row = db.prepare(`SELECT totp_secret FROM Empleados WHERE EmpleadosID = ?`).get(sess.uid);
    if (!row?.totp_secret) return res.status(400).json({ ok: false, error: "Primero generá el QR" });
    if (!verifyToken(token, row.totp_secret)) return res.status(400).json({ ok: false, error: "Código inválido" });

    db.prepare(`UPDATE Empleados SET totp_enabled = 1 WHERE EmpleadosID = ?`).run(sess.uid);
    return res.json({ ok: true, message: "2FA activado" });
  } catch (e) {
    console.error("[auth/2fa/enable]", e?.message || e);
    return res.status(500).json({ ok: false, error: "No se pudo activar 2FA" });
  }
});

// ===== 2FA: desactivar =====
router.post("/2fa/disable", async (req, res) => {
  try {
    const sess = readSession(req);
    if (!sess?.uid) return res.status(401).json({ ok: false, error: "No autenticado" });
    db.prepare(`UPDATE Empleados SET totp_enabled = 0, totp_secret = NULL WHERE EmpleadosID = ?`).run(sess.uid);
    return res.json({ ok: true, message: "2FA desactivado" });
  } catch (e) {
    console.error("[auth/2fa/disable]", e?.message || e);
    return res.status(500).json({ ok: false, error: "No se pudo desactivar 2FA" });
  }
});
export { verifyPassword };
export default router;