// Header/account controls and the site dialog shell. The shared sign-in
// element owns the providers, credential form, and sign-in feedback.
import { auth } from "./firebase-init.js";
import {
  GithubAuthProvider,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  beforeAuthStateChanged,
  onAuthStateChanged,
  signOut,
} from "https://www.gstatic.com/firebasejs/12.14.0/firebase-auth.js";

const STRINGS = {
  en: {
    dialog: "Sign in", close: "Close", title: "Sign in to OpenVaultDB", sub: "Access your vaults and apps.",
    github: "Continue with GitHub", google: "Continue with Google",
    signIn: "Sign in", signOut: "Sign out", account: "Account",
    loading: "Loading sign-in…", loadError: "Couldn’t load sign-in. Reload this page and try again.",
    finishing: "Waiting for your previous sign-in attempt to finish…",
    committing: "Finishing sign-in…",
    accountExists: "That email is already registered. Sign in instead.",
  },
  ru: {
    dialog: "Вход", close: "Закрыть", title: "Вход в OpenVaultDB", sub: "Доступ к вашим хранилищам и приложениям.",
    github: "Продолжить через GitHub", google: "Продолжить через Google",
    signIn: "Войти", signOut: "Выйти", account: "Аккаунт",
    loading: "Загрузка формы входа…", loadError: "Не удалось загрузить форму входа. Обновите страницу и попробуйте ещё раз.",
    finishing: "Ожидание завершения предыдущей попытки входа…",
    committing: "Завершаем вход…",
    accountExists: "Эта почта уже зарегистрирована. Войдите в аккаунт.",
  },
};
const language = /^ru(-|$)/i.test(document.documentElement.lang) ? "ru" : "en";
const L = STRINGS[language];

const USER_HOME = "/my/vaults";
const onUserPage = location.pathname.startsWith("/my");
let currentUser;

let modal;
let modalOpener;
let closeButton;
let notice;
let activeForm;
let registration;
let signingIn = false;
let committing = false;
let inertSet = [];

function buildModal() {
  modal = document.createElement("div");
  modal.className = "auth-overlay";
  modal.hidden = true;
  modal.innerHTML = `
    <div class="auth-dialog" role="dialog" aria-modal="true" aria-label="${L.dialog}">
      <button class="auth-close" type="button" aria-label="${L.close}">&times;</button>
      <h3 class="auth-title">${L.title}</h3>
      <p class="auth-sub">${L.sub}</p>
      <p class="auth-notice" role="status"></p>
    </div>`;
  closeButton = modal.querySelector(".auth-close");
  closeButton.addEventListener("click", dismissModal);
  modal.addEventListener("click", (event) => {
    if (event.target === modal) dismissModal();
  });
  document.body.appendChild(modal);
  notice = modal.querySelector(".auth-notice");
}

// The rest of the page, including the consent banner, stays inert until the
// modal closes. The browser traverses the form’s shadow tree between the ends.
function modalKeydown(event) {
  if (event.key === "Escape") {
    event.preventDefault();
    dismissModal();
    return;
  }
  if (event.key !== "Tab") return;
  const first = closeButton;
  const controls = activeForm?.shadowRoot?.querySelectorAll("button:enabled, input:enabled");
  const last = controls?.length ? controls[controls.length - 1] : first;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (activeForm?.shadowRoot?.activeElement ?? document.activeElement) === last) {
    event.preventDefault();
    first.focus();
  }
}

async function openModal(target = onUserPage ? null : USER_HOME) {
  if (!modal) buildModal();
  if (!modal.hidden) return;
  modalOpener = document.activeElement;
  modal.hidden = false;
  inertSet = Array.from(document.body.children).filter((el) => el !== modal && !el.inert);
  inertSet.forEach((el) => { el.inert = true; });
  document.documentElement.setAttribute("data-auth-modal-open", "");
  document.addEventListener("keydown", modalKeydown, true);
  closeButton.focus({ preventScroll: true });

  const form = document.createElement("sneat-sign-in");
  form.lang = language;
  form.setAttribute("providers", "github.com,google.com");
  form.setAttribute("email", "");
  form.providerLabels = { "github.com": L.github, "google.com": L.google };
  form.labels = { accountExists: L.accountExists };
  form.actions = {
    signInWithProvider: (id, signal) => completeSignIn(signal, target, () => {
      // Ordinary sign-in requests identity only. requestGithubToken handles
      // explicit repository consent independently.
      const provider = id === "github.com" ? new GithubAuthProvider() : new GoogleAuthProvider();
      return signInWithPopup(auth, provider);
    }),
    signInWithEmail: (email, password, signal) => completeSignIn(signal, target, () =>
      signInWithEmailAndPassword(auth, email, password)),
    signUpWithEmail: (email, password, signal) => completeSignIn(signal, target, () =>
      createUserWithEmailAndPassword(auth, email, password)),
  };
  activeForm = form;
  notice.hidden = false;
  notice.textContent = L.loading;
  try {
    registration ??= import("/vendor/sneat-sign-in/main.js").then(({ defineSneatSignIn }) => defineSneatSignIn());
    await registration;
    if (activeForm !== form) return;
    form.disabled = signingIn;
    notice.hidden = !signingIn;
    if (signingIn) notice.textContent = L.finishing;
    notice.after(form);
    if (!signingIn && document.activeElement === closeButton) {
      form.focus({ preventScroll: true });
    }
  } catch {
    if (activeForm === form) notice.textContent = L.loadError;
  }
}

function dismissModal() {
  if (!committing) closeModal();
}

function setCommitting(value) {
  committing = value;
  closeButton.setAttribute("aria-disabled", String(value));
  notice.hidden = !value;
  if (value) notice.textContent = L.committing;
}

function closeModal() {
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  activeForm?.remove();
  activeForm = null;
  inertSet.forEach((el) => { el.inert = false; });
  inertSet = [];
  document.documentElement.removeAttribute("data-auth-modal-open");
  document.removeEventListener("keydown", modalKeydown, true);
  if (modalOpener?.isConnected) modalOpener.focus({ preventScroll: true });
  modalOpener = null;
}

async function completeSignIn(signal, target, authenticate) {
  if (signingIn) throw new Error(L.finishing);
  const unguard = beforeAuthStateChanged(auth, (user) => {
    if (!user) return;
    signal.throwIfAborted();
    // Firebase will notify auth observers before authenticate() resolves.
    // Keep the dialog open once the session can no longer be dismissed safely.
    setCommitting(true);
  });
  signingIn = true;
  try {
    const { user } = await authenticate();
    if (signal.aborted) {
      // Firebase operations can outlive the dialog. Drop a late result only
      // if it still owns the Firebase session.
      if (user && auth.currentUser === user) await signOut(auth);
      return;
    }
    closeModal();
    if (target) location.assign(target);
  } finally {
    unguard();
    if (committing) setCommitting(false);
    signingIn = false;
    updateAuthState(auth.currentUser ?? null);
    if (activeForm?.disabled) {
      activeForm.disabled = false;
      notice.hidden = true;
    }
  }
}

// Step-up GitHub authorization: request a GitHub OAuth token with specific
// scopes on demand — e.g. ["public_repo"] to browse public repos, ["repo"] for
// private ones. The token is only exposed on the credential right after the
// popup (Firebase never persists it), so we stash it in sessionStorage.
export async function requestGithubToken(scopes) {
  const provider = new GithubAuthProvider();
  (scopes || []).forEach((s) => provider.addScope(s));
  const result = await signInWithPopup(auth, provider);
  const cred = GithubAuthProvider.credentialFromResult(result);
  const token = cred && cred.accessToken;
  if (token) {
    try {
      sessionStorage.setItem("gh_access_token", token);
      sessionStorage.setItem("gh_token_scope", (scopes || []).join(" "));
    } catch {}
  }
  return token;
}

// ---- Header slot + gating ------------------------------------------------
function renderSlots(user) {
  document.querySelectorAll("[data-auth-slot]").forEach((slot) => {
    slot.textContent = "";
    if (user) {
      const chip = document.createElement("a");
      chip.className = "user-chip";
      chip.href = USER_HOME;
      const name = user.displayName || user.email || L.account;
      const initial = (name.trim()[0] || "?").toUpperCase();
      chip.innerHTML = `<span class="user-avatar">${initial}</span><span class="user-name"></span>`;
      chip.querySelector(".user-name").textContent = name;
      const out = document.createElement("button");
      out.className = "btn-signout";
      out.type = "button";
      out.textContent = L.signOut;
      out.addEventListener("click", () => signOut(auth));
      slot.append(chip, out);
    } else {
      const btn = document.createElement("button");
      btn.className = "btn-signin";
      btn.type = "button";
      btn.textContent = L.signIn;
      btn.addEventListener("click", () => openModal());
      slot.append(btn);
    }
  });
}

function applyGating(user) {
  document.querySelectorAll("[data-auth-required]").forEach((el) => { el.hidden = !user; });
  document.querySelectorAll("[data-auth-anon]").forEach((el) => { el.hidden = !!user; });
}

// Click handling:
//  - [data-auth-cta]  a link that requires sign-in; when signed out, open the
//    modal and redirect to the link's href after a successful sign-in.
//  - [data-auth-open] any element that just opens the sign-in modal.
document.addEventListener("click", (e) => {
  const cta = e.target.closest("[data-auth-cta]");
  if (cta) {
    if (currentUser) return; // signed in — let the link navigate normally
    e.preventDefault();
    openModal(cta.getAttribute("href") || USER_HOME);
    return;
  }
  const opener = e.target.closest("[data-auth-open]");
  if (opener) { e.preventDefault(); openModal(); }
});

function updateAuthState(user) {
  if (currentUser === user) return;
  currentUser = user;
  renderSlots(user);
  applyGating(user);
}

onAuthStateChanged(auth, (user) => {
  if (!signingIn) updateAuthState(user);
});
