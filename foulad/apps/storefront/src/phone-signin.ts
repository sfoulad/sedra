/**
 * Phone sign-in page at sedra.one/account/signin/phone (owner decision 2026-11-30, ADR 0018): the ONLY storefront
 * page that runs scripts, to obtain reCAPTCHA Enterprise tokens and a Firebase App Check token. Every other page,
 * including every store page and every other account page, keeps `script-src 'none'` (tests in
 * test/phone-signin.test.mjs). Pure, unit-tested.
 *
 * Scripts allowed on that one page: one inline script with a per-response nonce, Google's reCAPTCHA Enterprise loader
 * (https://www.google.com/recaptcha/ and https://www.gstatic.com/recaptcha/) and the Firebase JS SDK pinned to
 * FIREBASE_JS_VERSION (app and app-check compat builds only; no Firebase Auth: Core sends the SMS).
 */
export const FIREBASE_JS_VERSION = "12.0.0"
export const PHONE_SIGNIN_PATH = "/account/signin/phone"
/** The code entry page (D15): GET only; it gets a nonce-only script policy for the resend countdown and WebOTP. */
export const CODE_PAGE_PATH = "/account/signin/phone/code"
export const FIREBASE_SCRIPTS = [
  `https://www.gstatic.com/firebasejs/${FIREBASE_JS_VERSION}/firebase-app-compat.js`,
  `https://www.gstatic.com/firebasejs/${FIREBASE_JS_VERSION}/firebase-app-check-compat.js`,
]
export const recaptchaScript = (siteKey: string) => `https://www.google.com/recaptcha/enterprise.js?render=${encodeURIComponent(siteKey)}`

/** Only the GET of the phone page gets the script policy (its form posts land on script-free pages). */
export const isPhoneScriptPage = (method: string, path: string) => method === "GET" && path.replace(/\/+$/, "") === PHONE_SIGNIN_PATH

export const isCodePage = (method: string, path: string) => method === "GET" && path.replace(/\/+$/, "") === CODE_PAGE_PATH

/** The Content-Security-Policy of the code page: one inline script with a nonce, nothing else may run, no third-party host. */
export function codePageCsp(nonce: string) {
  return [
    "default-src 'self'", "img-src 'self' https: data:", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "font-src https://fonts.gstatic.com",
    `script-src 'nonce-${nonce}'`, "connect-src 'none'", "form-action 'self'", "frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'",
  ].join("; ")
}

/**
 * The code page script (D15, premium sign-in): (1) the resend countdown, enabling the "send a new code" link when it reaches 0;
 * (2) WebOTP where the browser supports it (Chrome on Android): reads the SMS code from the system sheet, fills the field and submits.
 * It reads two data attributes only and sends nothing anywhere. Without scripts the page still works: the field carries
 * autocomplete="one-time-code" (iOS and Android keyboards offer the code), and the resend link is enabled after the cooldown on reload.
 * Note: WebOTP needs the SMS to end with "@sedra.one #123456" (origin-bound format); Firebase's message format is not controlled by Core,
 * so WebOTP may simply not trigger. That is harmless.
 */
export const CODE_PAGE_SCRIPT = `(() => {
  const root = document.getElementById("code-root");
  if (!root) return;
  const left = parseInt(root.dataset.resend || "0", 10);
  const link = document.getElementById("resend-link");
  const text = document.getElementById("resend-text");
  const ar = root.dataset.lang === "ar";
  const digits = (n) => ar ? String(n).replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[d]) : String(n);
  let s = left;
  const tick = () => {
    if (s > 0) {
      text.textContent = text.dataset.wait.replace("{n}", digits(s));
      s -= 1;
      setTimeout(tick, 1000);
    } else {
      text.hidden = true;
      link.hidden = false;
    }
  };
  tick();
  const input = document.getElementById("code");
  if ("OTPCredential" in window && input) {
    const ac = new AbortController();
    input.form.addEventListener("submit", () => ac.abort());
    navigator.credentials.get({ otp: { transport: ["sms"] }, signal: ac.signal }).then((o) => {
      if (o && o.code) { input.value = o.code; input.form.submit(); }
    }).catch(() => {});
  }
})();`

export function newNonce() {
  const b = new Uint8Array(18)
  crypto.getRandomValues(b)
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** The Content-Security-Policy of the phone page (exact hosts, nonce for the inline script). */
export function phonePageCsp(nonce: string) {
  return [
    "default-src 'self'",
    "img-src 'self' https: data:",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    `script-src 'nonce-${nonce}' https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/ https://www.gstatic.com/firebasejs/${FIREBASE_JS_VERSION}/`,
    "frame-src https://www.google.com/recaptcha/ https://recaptcha.google.com/recaptcha/",
    // The App Check web SDK (firebase 12.0.0: @firebase/app-check 0.11.0) exchanges tokens at
    // content-firebaseappcheck.googleapis.com; with only firebaseappcheck.googleapis.com the exchange is blocked.
    "connect-src 'self' https://www.google.com/recaptcha/ https://content-firebaseappcheck.googleapis.com",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "object-src 'none'",
  ].join("; ")
}

export type PhonePageConfig = { siteKey: string; appCheckKey: string; apiKey: string; appId: string; projectId: string }

/** Public configuration for the page (no secrets: Firebase web config, site keys). Null when anything is missing. */
export function phonePageConfig(env: Record<string, unknown>, coreSiteKey: string | null): PhonePageConfig | null {
  const s = (k: string) => (typeof env[k] === "string" && (env[k] as string).length ? (env[k] as string) : null)
  const cfg = { siteKey: coreSiteKey ?? "", appCheckKey: s("FIREBASE_APP_CHECK_SITE_KEY") ?? "", apiKey: s("FIREBASE_WEB_API_KEY") ?? "", appId: s("FIREBASE_WEB_APP_ID") ?? "", projectId: s("FIREBASE_PROJECT_ID") ?? "" }
  return Object.values(cfg).every(Boolean) ? cfg : null
}

/**
 * The inline script: before the form is posted, two reCAPTCHA Enterprise tokens (action sendVerificationCode for
 * Firebase, action sedra_phone_start for Core's own assessment; a token can be assessed only once) and an App Check
 * token are put into hidden fields. The configuration is read from a JSON data block (not executed).
 */
export const PHONE_PAGE_SCRIPT = `(() => {
  const cfg = JSON.parse(document.getElementById("phone-cfg").textContent);
  firebase.initializeApp({ apiKey: cfg.apiKey, appId: cfg.appId, projectId: cfg.projectId });
  const appCheck = firebase.appCheck();
  appCheck.activate(new firebase.appCheck.ReCaptchaEnterpriseProvider(cfg.appCheckKey), true);
  const form = document.getElementById("phone-form");
  form.addEventListener("submit", async (e) => {
    if (form.dataset.ready === "1") return;
    e.preventDefault();
    form.querySelector("button").disabled = true;
    try {
      await new Promise((r) => grecaptcha.enterprise.ready(r));
      const [t1, t2, ac] = await Promise.all([
        grecaptcha.enterprise.execute(cfg.siteKey, { action: "sendVerificationCode" }),
        grecaptcha.enterprise.execute(cfg.siteKey, { action: "sedra_phone_start" }),
        appCheck.getToken(false),
      ]);
      form.elements.recaptcha_token.value = t1;
      form.elements.assessment_token.value = t2;
      form.elements.app_check.value = ac.token;
      form.dataset.ready = "1";
      form.submit();
    } catch (_) {
      form.querySelector("button").disabled = false;
      document.getElementById("phone-error").hidden = false;
    }
  });
})();`
