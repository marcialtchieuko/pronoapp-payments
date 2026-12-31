const PLANS = {
  afrique: {
    daily: { amount: 1000, currency: "XAF", days: 1 },
    weekly: { amount: 5000, currency: "XAF", days: 7 },
    monthly: { amount: 15000, currency: "XAF", days: 30 },
  },
  afrique_ouest: {
    daily: { amount: 1000, currency: "XOF", days: 1 },
    weekly: { amount: 5000, currency: "XOF", days: 7 },
    monthly: { amount: 15000, currency: "XOF", days: 30 },
  },
  europe: {
    daily: { amount: 2, currency: "EUR", days: 1 },
    weekly: { amount: 8, currency: "EUR", days: 7 },
    monthly: { amount: 23, currency: "EUR", days: 30 },
  },
};

const PLAN_NAMES = { daily: "Journalier", weekly: "Hebdomadaire", monthly: "Mensuel" };

// Pays utilisant le XAF (zone CEMAC)
const XAF_COUNTRIES = ["CM", "GA", "CG", "TD", "CF", "GQ"];
// Pays utilisant le XOF (zone UEMOA)
const XOF_COUNTRIES = ["SN", "CI", "ML", "BF", "NE", "TG", "BJ", "GW"];
// Pays d'Europe utilisant l'euro (liste large, pas exhaustive)
const EUROPE_COUNTRIES = [
  "FR", "DE", "ES", "IT", "PT", "BE", "NL", "LU", "IE", "AT",
  "FI", "GR", "SK", "SI", "EE", "LV", "LT", "CY", "MT", "HR",
  "GB", "CH", "SE", "DK", "NO", "PL", "CZ", "RO", "HU", "BG",
];

function detectRegionFromCountry(countryCode) {
  if (!countryCode) return null;
  if (XAF_COUNTRIES.includes(countryCode)) return "afrique";
  if (XOF_COUNTRIES.includes(countryCode)) return "afrique_ouest";
  if (EUROPE_COUNTRIES.includes(countryCode)) return "europe";
  return null;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    // Permet de vérifier quelle version des tarifs est en ligne.
    if (url.pathname === "/plans" && request.method === "GET") {
      return json(PLANS);
    }

    if (url.pathname === "/create-payment" && request.method === "POST") {
      return handleCreatePayment(request, env);
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      return handleWebhook(request, env);
    }

    if (url.pathname === "/confirm-payment" && request.method === "POST") {
      return handleConfirmPayment(request, env);
    }

    if (url.pathname === "/confirm-payment" && request.method === "GET") {
      const reference = url.searchParams.get("reference");
      return handleConfirmPayment(request, env, reference);
    }

    return new Response("Not found", { status: 404, headers: CORS_HEADERS });
  },
};

async function handleCreatePayment(request, env) {
  try {
    const body = await request.json();
    const { plan, region, userId, email } = body || {};
    const detectedCountry = request.cf?.country || "";
    console.log("create-payment body reçu:", JSON.stringify(body), "pays détecté:", detectedCountry);

    const autoRegion = detectRegionFromCountry(detectedCountry);
    const regionKey = autoRegion || (PLANS[region] ? region : "afrique");
    const planInfo = PLANS[regionKey][plan];
    console.log("regionKey retenue:", regionKey, "(auto:", autoRegion, ") planInfo:", JSON.stringify(planInfo));

    if (!planInfo || !userId || !email) {
      return json({ error: "Requête invalide" }, 400);
    }

    const reference = `pronoapp_${userId}_${Date.now()}`;

    const res = await fetch("https://api.notchpay.co/payments/initialize", {
      method: "POST",
      headers: {
        Authorization: env.NOTCHPAY_PUBLIC_KEY,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        email,
        amount: planInfo.amount,
        currency: planInfo.currency,
        reference,
        description: `Abonnement VIP PronoApp - ${PLAN_NAMES[plan]}`,
        callback: env.APP_URL,
        metadata: { user_id: userId, days: planInfo.days, plan, region: regionKey },
      }),
    });

    const data = await res.json();

    if (!res.ok || !data.authorization_url) {
      return json({ error: "Impossible d'initialiser le paiement", details: data }, 502);
    }

    return json({ authorization_url: data.authorization_url });
  } catch (err) {
    return json({ error: "Erreur serveur" }, 500);
  }
}

async function handleWebhook(request, env) {
  const payload = await request.text();
  const signature = request.headers.get("x-notch-signature") || "";

  const valid = await verifySignature(payload, signature, env.NOTCHPAY_WEBHOOK_HASH);
  if (!valid) {
    console.log("webhook: signature invalide");
    return new Response("Invalid signature", { status: 400 });
  }

  let event;
  try {
    event = JSON.parse(payload);
  } catch {
    return new Response("Bad payload", { status: 400 });
  }

  console.log("webhook reçu:", JSON.stringify(event));

  const data = event?.data || {};
  const reference = data.reference;
  const meta = data.metadata || {};
  const userId = meta.user_id;
  const days = Number(meta.days) || 0;
  const plan = meta.plan || null;

  if (!reference || !userId || !days) {
    console.log("webhook: donnees manquantes", { reference, userId, days });
    return new Response("OK", { status: 200 });
  }

  // Ne jamais faire confiance au seul contenu du webhook : on revérifie le
  // vrai statut directement aupres de NotchPay avant de débloquer quoi que ce soit.
  let realStatus = data.status;
  try {
    const verifyRes = await fetch(`https://api.notchpay.co/payments/${reference}`, {
      headers: {
        Authorization: env.NOTCHPAY_PUBLIC_KEY,
        Accept: "application/json",
      },
    });
    const verifyData = await verifyRes.json();
    console.log("verify status http:", verifyRes.status, "body:", JSON.stringify(verifyData));
    realStatus =
      verifyData?.transaction?.status || verifyData?.data?.status || verifyData?.status || realStatus;
  } catch (e) {
    console.log("verify a échoué:", e.message);
  }

  console.log("statut final retenu:", realStatus);

  if (SUCCESS_STATUSES.includes(realStatus)) {
    await unlockVip(env, reference, userId, plan, days);
  }

  return new Response("OK", { status: 200 });
}

const SUCCESS_STATUSES = ["complete", "completed", "success", "successful"];

// La base ne compte chaque référence qu'une seule fois (voir apply_payment).
async function unlockVip(env, reference, userId, plan, days) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/apply_payment`, {
    method: "POST",
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ p_reference: reference, p_user: userId, p_plan: plan, p_days: days }),
  });
  const text = await res.text();
  console.log("maj supabase statut:", res.status, text);
  return res.ok && text === "true";
}

async function handleConfirmPayment(request, env, refFromQuery) {
  try {
    let reference = refFromQuery;
    if (!reference) {
      const body = await request.json();
      reference = body?.reference;
    }
    if (!reference) {
      return json({ success: false, error: "reference manquante" }, 400);
    }

    const verifyRes = await fetch(`https://api.notchpay.co/payments/${reference}`, {
      headers: {
        Authorization: env.NOTCHPAY_PUBLIC_KEY,
        Accept: "application/json",
      },
    });
    const verifyData = await verifyRes.json();
    console.log("confirm-payment verify body:", JSON.stringify(verifyData));

    const tx = verifyData?.transaction || verifyData?.data || {};
    const status = tx.status;
    const meta = tx.metadata || {};
    const userId = meta.user_id;
    const days = Number(meta.days) || 0;
    const plan = meta.plan || null;

    if (SUCCESS_STATUSES.includes(status) && userId && days > 0) {
      const ok = await unlockVip(env, reference, userId, plan, days);
      return json({ success: ok, status });
    }

    return json({ success: false, status: status || "unknown" });
  } catch (e) {
    return json({ success: false, error: "Erreur serveur" }, 500);
  }
}

async function verifySignature(payload, signature, secret) {
  if (!secret || !signature) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex === signature;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}
