/**
 * The OpenLimiter window: one screen.
 *
 * It reads the same snapshot cache the command line tool writes, runs it
 * through the same engine the command line tool runs, and renders the result.
 * Every rule applied here, what a valid meter is, when a reading goes stale,
 * which provider is under the most pressure, comes out of packages/core
 * as compiled. Nothing about quota is decided in this file.
 *
 * Rust sits behind ./backend.js for everything this file cannot do itself.
 * Network traffic is limited to provider reads a person explicitly connected
 * and optional Pro sync after sign in.
 */
import {
  dedupeFailures,
  failureSentence,
} from "./engine/core/index.js";
/* The one projection, names and drawing Home shares with the edge panel. */
import {
  fixWords,
  holdReadings,
  inventoryModel,
  limitsKey,
  limitsModel,
  limitRow,
  officialMark,
  patchLimits,
  projectReadings,
  renderLimits,
  splitInventory,
  switchedOff,
} from "./readings.js";
import { providerCode, providerName, say } from "./names.js";
import { createOrderStore, ORDER_CHANGED_EVENT, reorderList } from "./reorder.js";
import { renderPlanCap } from "./plan-cap.js";
import { paintSyncChoice, refreshDesktopTrial, renderSettings, tickDesktopTrial, TRIAL_URL, useOrderStore, wireUpdates } from "./settings.js";
import { mountAgents } from "./agents.js";
import { checkPlanEnd, KEYS_EN, keyRows, refreshEntitlement, renderKeys, renderPro, resetProAccount } from "./pro.js";
/* The phone panel and the device list it produces. Both live behind an
   account, and both are drawn by their own module rather than here. */
import {
  initPairing,
  pairingPanelClosed,
  pairingPanelOpened,
  setPairingAccountState,
} from "./pairing.js";
/* Every sentence the sign in can say, in a module that imports nothing. */
import {
  REOPEN_AFTER_MILLISECONDS,
  REOPEN_FAILED,
  SIGNED_IN_DWELL_MILLISECONDS,
  openingSentence,
  signInFailureSentence,
  signedInSentence,
} from "./sign-in-states.js";
import { initEmailCode } from "./email-code.js";
/* Every word the Rust process hears from this file goes through the backend
   adapter, so a build without a given command degrades to an honest absence
   instead of a module level crash, and a static serve of these files renders
   the screen with every tool's step rather than nothing at all. */
import {
  BACKEND_ABSENT,
  accountCancelLogin,
  accountLogout,
  accountOauth,
  accountOauthReopen,
  accountSetSync,
  accountStatus,
  accountSyncConfiguredSnapshot,
  apiSpendRefresh,
  apiSpendRemoveSource,
  disconnectProvider,
  apiSpendStatus,
  autostartFirstRunComplete,
  claudePollEnabled,
  checkForUpdate,
  followView,
  installUpdate,
  listConnections,
  listDetectedProviders,
  listen,
  normalizeConnectionList,
  proDisconnect,
  openDownloadPage,
  openLink,
  providerOrder,
  readCache,
  refreshHome,
  setClaudePollEnabled,
  setProviderEnabled,
  setProviderOrder,
} from "./backend.js";
import { readConfiguredProviders, readRemovedProviders, homeSelectionControl } from "./configured-providers.js";
import { bindHomeRefresh } from "./home-refresh.js";
import { headerPopovers } from "./header-popovers.js";
import { accountOfferShown, homeProviders } from "./home-state.js";
/* Every value on a failure card came off a file this window did not write, so
   the card is built out of nodes and text rather than out of a markup string. */
import { buildFailureRow } from "./failure-rows.js";
import { claudeRuntimeNotice, initConnections, refreshConnection } from "./connections.js";
import { ACCOUNT_OFFER_STORAGE_KEY, initFirstRun } from "./first-run.js";
import { initWhatsNew, openWhatsNew } from "./whats-new.js";
import { tabSwitcher } from "./tabs.js";

/** Where the theme choice is kept, matching the key the site's toggle uses. */
const THEME_KEY = "openlimiter-theme";

const elements = {
  usageRows: document.getElementById("usage-rows"),
  usageEmpty: document.getElementById("usage-empty"),
  usageConnect: document.getElementById("usage-connect"),
  spendSection: document.getElementById("spend-section"),
  spendRows: document.getElementById("spend-rows"),
  toolRows: document.getElementById("tool-rows"),
  keyRows: document.getElementById("key-rows"),
  agentsSection: document.getElementById("agents-section"),
  agentsMount: document.getElementById("agents-mount"),
  menuButton: document.getElementById("menu-button"),
  menu: document.getElementById("app-menu"),
  menuEmail: document.getElementById("menu-account-email"),
  menuBackend: document.getElementById("menu-backend-state"),
  menuSync: document.getElementById("menu-sync"),
  menuSyncLabel: document.querySelector("#menu-signed-in .menu-line > span"),
  menuSyncOff: document.getElementById("menu-sync-off"),
  menuUpdate: document.getElementById("menu-update"),
  menuLogout: document.getElementById("menu-logout"),
  menuSignIn: document.getElementById("menu-signin"),
  menuSignInButton: document.getElementById("menu-sign-in"),
  menuSignedIn: document.getElementById("menu-signed-in"),
  phoneButton: document.getElementById("phone-button"),
  phonePopover: document.getElementById("phone-popover"),
  signIn: document.getElementById("sign-in"),
  signInBody: document.getElementById("sign-in-body"),
  signInClose: document.getElementById("sign-in-close"),
  signInStatus: document.getElementById("sign-in-status"),
  signInStatusText: document.getElementById("sign-in-status-text"),
  signInEmailStatus: document.getElementById("sign-in-email-status"),
  signInEmailStatusText: document.getElementById("sign-in-email-status-text"),
  signInReopen: document.getElementById("account-oauth-reopen"),
  signInSuccess: document.querySelector("#sign-in-body .sign-in-success"),
  signInSuccessText: document.getElementById("sign-in-success-text"),
  signInGoogle: document.getElementById("account-google"),
  signInGithub: document.getElementById("account-github"),
  signInMicrosoft: document.getElementById("account-microsoft"),
  accountOffer: document.getElementById("account-offer"),
  accountOfferSignIn: document.getElementById("account-offer-sign-in"),
  accountOfferDismiss: document.getElementById("account-offer-dismiss"),
  updateBanner: document.getElementById("update-banner"),
  offlineBanner: document.getElementById("offline-banner"),
  refreshStatus: document.getElementById("home-refresh-status"),
  failures: document.getElementById("failures"),
  loading: document.getElementById("loading"),
  planCapMount: document.getElementById("plan-cap-mount"),
  proMount: document.getElementById("pro-mount"),
  settingsMount: document.getElementById("settings-appearance"),
};

/* ------------------------------------------------ account, menu and alerts */

function closeHeaderPopovers() {
  popovers.close();
}

// Handle external links before the shell's document listener sees the same click.
document.documentElement.addEventListener("click", (event) => {
  const link = event.target.closest("a");
  if (event.defaultPrevented || link?.getAttribute("target") !== "_blank") return;
  event.preventDefault();
  event.stopPropagation();
  void openLink(link.href);
});

/** Whether a session exists right now. The menu and the phone panel both
    branch on it, so it has one owner and is read rather than guessed. */
let signedIn = false;
let accountEmail = null;
let accountRead = 0;
/* False until the account answers, so the offer never flashes for a person
   who turns out to be signed in. */
let accountKnown = false;
/* Whether Usage draws at least one bar: the offer waits for the first one. */
let hasBars = false;

function readAccountOffer() {
  try {
    return window.localStorage.getItem(ACCOUNT_OFFER_STORAGE_KEY);
  } catch {
    return null;
  }
}

function settleAccountOffer(value) {
  try {
    window.localStorage.setItem(ACCOUNT_OFFER_STORAGE_KEY, value);
  } catch {
    /* Storage refused. The card still goes for this window. */
  }
}

/** The account card under the bars: a fresh install's one offer, once. */
function paintAccountOffer() {
  if (elements.accountOffer === null) return;
  elements.accountOffer.hidden = !accountOfferShown({ offer: readAccountOffer(), accountKnown, signedIn, hasBars });
}

elements.accountOfferSignIn?.addEventListener("click", openSignIn);
elements.accountOfferDismiss?.addEventListener("click", () => {
  settleAccountOffer("dismissed");
  paintAccountOffer();
});

function applyAccountState(status) {
  if (status === null || typeof status !== "object") return;
  accountRead += 1;
  const email = status.signedIn === true ? status.email ?? null : null;
  const changed = accountKnown && (signedIn !== (status.signedIn === true) || accountEmail !== email);
  accountEmail = email;
  if (changed) {
    spendGeneration += 1;
    spendStatus = null;
    paintKeys(new Date().toISOString());
  }
  signedIn = status.signedIn === true;
  accountKnown = true;
  /* A person with an account has nothing left to be offered. */
  if (signedIn) settleAccountOffer("done");
  paintAccountOffer();
  elements.menuEmail.textContent = signedIn
    ? String(status.email ?? "Signed in")
    : "Signed out";
  elements.menuBackend.textContent =
    status.backendReachable === false && signedIn ? "Cached session" : "";
  paintSyncChoice(elements.menuSync, elements.menuSyncLabel, elements.menuSyncOff, status);
  elements.offlineBanner.hidden = !(signedIn && status.backendReachable === false);
  /* A locked store can hide the session too. Keep the repair available. */
  if (elements.menuSignIn !== null) elements.menuSignIn.hidden = signedIn;
  if (elements.menuSignedIn !== null) elements.menuSignedIn.hidden = !signedIn && !status.syncUnreadable;
  if (elements.menuLogout !== null) elements.menuLogout.hidden = !signedIn;
  setPairingAccountState(signedIn, changed);
  if (changed) resetProAccount();
  else void refreshDesktopTrial(status);
}

/* ------------------------------------------------------------- signing in */

/**
 * One sign in body, in the sheet.
 *
 * The body, the three provider buttons with their marks, the rule, the email
 * steps behind their quiet link (email-code.js) and the status line, is one
 * set of nodes, and the sheet owns it: the account menu, the phone popover
 * and the offer under the first bar all open the sheet, so there is exactly
 * one code field in the document and one place for a sign in bug to live.
 *
 * Every state the body can be in is drawn rather than printed: a browser tab
 * opening, the service refusing a provider it has not switched on, a code on
 * its way, a session arriving. The sentences come from sign-in-states.js;
 * this file only decides when each one is shown.
 */
function signInControls() {
  return [
    elements.signInGithub,
    elements.signInGoogle,
    elements.signInMicrosoft,
  ].filter((control) => control !== null);
}

const emailCode = initEmailCode({
  run: runSignIn,
  say: (tone, text) => setSignInStatus(tone, text, "email"),
});

/** Whether a sign in is in flight. One at a time, whichever button started it. */
let signInBusy = false;

/** Counts the attempts, so a late answer never ends a later one. */
let signInAttempt = 0;
let signInCloseTimer = null;
let cancellingLogin = null;

/** The control that started the attempt in flight. It carries the spinner. */
let signInPressed = null;

/** The timer that offers the browser link again once a tab has had its time. */
let signInReopenTimer = null;

/* Two status rows, one under the provider buttons and one under the email
   steps, so an answer lands right under the control that asked for it. A
   provider's refusal never opens the form and never lands under it. */
function statusRegion(slot) {
  return slot === "email"
    ? { row: elements.signInEmailStatus, text: elements.signInEmailStatusText }
    : { row: elements.signInStatus, text: elements.signInStatusText };
}

function clearSignInStatus(slot) {
  const region = statusRegion(slot);
  region.row?.removeAttribute("data-tone");
  if (region.text !== null) region.text.textContent = "";
}

/** The status line: a tone and a sentence in one row, the other row cleared. */
function setSignInStatus(tone, text, slot = "provider") {
  clearSignInStatus(slot === "email" ? "provider" : "email");
  if (tone === null) {
    clearSignInStatus(slot);
    return;
  }
  const region = statusRegion(slot);
  if (region.row === null) return;
  region.row.dataset.tone = tone;
  if (region.text !== null) region.text.textContent = text;
  /* In the smallest window the row can be under the fold of the sheet. */
  region.row.scrollIntoView?.({ block: "nearest" });
}

/* While an attempt is in flight the pressed control keeps its fill and shows
   the spinner, and everything else in the body steps back to seventy percent
   rather than greying out. */
function setSignInBusy(busy, pressed = null) {
  signInBusy = busy;
  signInPressed?.removeAttribute("data-working");
  signInPressed = busy ? pressed : null;
  signInPressed?.setAttribute("data-working", "true");
  elements.signInBody?.setAttribute("aria-busy", busy ? "true" : "false");
  for (const control of signInControls()) control.disabled = busy;
  emailCode.busy(busy);
}

function offerReopen(show) {
  if (elements.signInReopen !== null) elements.signInReopen.hidden = !show;
}

function stopReopenTimer() {
  if (signInReopenTimer !== null) window.clearTimeout(signInReopenTimer);
  signInReopenTimer = null;
  offerReopen(false);
}

/* The arrival. The body gives way to one check and the address, with nothing
   live underneath it. The row under the providers has no tone now, so it has
   no size on screen and keeps its place in the accessibility tree: the
   sentence is announced from there while the check is what is seen. */
function showSignedIn(sentence) {
  if (elements.signInBody === null) return;
  setSignInStatus(null, "");
  elements.signInBody.dataset.state = "signed-in";
  if (elements.signInSuccess !== null) elements.signInSuccess.hidden = false;
  if (elements.signInSuccessText !== null) elements.signInSuccessText.textContent = sentence;
  if (elements.signInStatusText !== null) elements.signInStatusText.textContent = sentence;
}

/** The body at rest: nothing said, nothing typed, every control live. */
function resetSignInBody() {
  if (signInCloseTimer !== null) window.clearTimeout(signInCloseTimer);
  signInCloseTimer = null;
  stopReopenTimer();
  setSignInBusy(false);
  setSignInStatus(null, "");
  emailCode.rest();
  if (elements.signInBody !== null) delete elements.signInBody.dataset.state;
  if (elements.signInSuccess !== null) elements.signInSuccess.hidden = true;
}

/** Where focus was when the sheet opened, so closing can put it back. */
let signInOpener = null;

/*
 * The sheet is a native modal dialog. showModal puts it in the top layer and
 * makes the window behind it inert, so focus cannot wander out of it, and
 * Escape is the dialog's own cancel.
 */
function openSignIn() {
  if (elements.signIn === null) return;
  closeHeaderPopovers();
  signInOpener = document.activeElement;
  resetSignInBody();
  if (!elements.signIn.open) elements.signIn.showModal();
  if (!emailCode.focus()) elements.signInGithub?.focus();
}

function closeSignIn() {
  if (elements.signIn === null) return;
  if (elements.signIn.open) elements.signIn.close();
}

/* Back to the control that opened the sheet. When it has gone (the offer
   card hides once somebody signs in, the phone popover closes as the sheet
   opens), focus lands on the selected tab rather than nowhere. */
function restoreFocus(opener) {
  if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
  if (opener instanceof HTMLElement && document.activeElement === opener) return;
  document.querySelector('[role="tab"][aria-selected="true"]')?.focus();
}

/* Tab wraps at both ends of the sheet: the window behind is inert, and the
   keyboard never walks out of the dialog into the browser's own chrome. */
elements.signIn?.addEventListener("keydown", (event) => {
  if (event.key !== "Tab") return;
  const stops = [...elements.signIn.querySelectorAll("button, input, select, textarea, [href]")]
    .filter((node) => !node.disabled && node.getClientRects().length > 0);
  if (stops.length === 0) return;
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

/* Every way out ends here: Not now, the backdrop, Escape and a finished
   sign in all close the dialog. */
elements.signIn?.addEventListener("close", () => {
  signInAttempt += 1;
  if (signInBusy) cancellingLogin = accountCancelLogin();
  resetSignInBody();
  restoreFocus(signInOpener);
  signInOpener = null;
});

/**
 * Run one sign in to its drawn end.
 *
 * `provider` is the OAuth provider the attempt is about, or null for the
 * email steps, and it is what lets a refusal be worded for the button that
 * was pressed. A success has its moment on screen before the body is put
 * away, and only then is the arrival announced to the window, so first run
 * finishes on a drawn state rather than on a dialog that vanished mid
 * sentence.
 */
async function runSignIn(action, provider, working, pressed) {
  if (signInBusy) return { ok: false, kind: "oauth_busy", displayed: false };
  const slot = provider === null ? "email" : "provider";
  const attempt = ++signInAttempt;
  setSignInBusy(true, pressed);
  setSignInStatus("working", working, slot);
  // A late close command must not cancel the next attempt.
  if (cancellingLogin) {
    await cancellingLogin;
    if (attempt !== signInAttempt) return { ok: false, displayed: false };
    cancellingLogin = null;
  }
  if (provider !== null) {
    /* A browser tab gets its time. After that the link is offered again, for
       a tab that was closed or lost, and only while the attempt still waits. */
    signInReopenTimer = window.setTimeout(() => {
      signInReopenTimer = null;
      if (signInBusy) offerReopen(true);
    }, REOPEN_AFTER_MILLISECONDS);
  }
  const result = await action();
  if (attempt !== signInAttempt) {
    /* Closed in the very moment it was saved: the broker knows who is signed in. */
    if (result.ok && result.value?.signedIn === true) {
      const read = ++accountRead;
      void accountStatus().then((status) => { if (read === accountRead && status.ok) applyAccountState(status.value); });
    }
    return { ...result, displayed: false };
  }
  stopReopenTimer();
  /* The email went out: a step done, and nobody signed in yet. */
  const emailed = result.ok && result.value === null;
  if (!result.ok || result.value?.signedIn !== true) {
    setSignInBusy(false);
    if (emailed) {
      setSignInStatus(null, "");
      return result;
    }
    setSignInStatus("error", signInFailureSentence(result, provider), slot);
    /* `displayed` tells a caller that drew its own button that the refusal is
       already on screen, so the same sentence does not land twice. */
    return { ...result, ok: false, displayed: true };
  }
  emailCode.forget();
  applyAccountState(result.value);
  void refreshEntitlement();
  syncConfigured();
  setSignInBusy(false);
  showSignedIn(signedInSentence(result.value.email));
  void refresh();
  signInCloseTimer = window.setTimeout(closeSignIn, SIGNED_IN_DWELL_MILLISECONDS);
  return { ok: true, displayed: true };
}

/**
 * One way in, whichever button was pressed and wherever it was drawn.
 *
 * GitHub, Google and Microsoft are buttons in the one body, and all three
 * reach `runSignIn`, which is what applies the account state and draws the
 * arrival; the busy state lands on the button that was pressed. A path that
 * skips it signs somebody in and leaves the screen where it was.
 */
function continueWith(provider) {
  const known = { google: elements.signInGoogle, github: elements.signInGithub, azure: elements.signInMicrosoft };
  const control = known[provider] ?? elements.signInGithub;
  return runSignIn(() => accountOauth(provider), provider, openingSentence(provider), control);
}

elements.signInClose?.addEventListener("click", closeSignIn);
elements.menuSignInButton?.addEventListener("click", openSignIn);
/* The plan card repaints, so the button is reached by delegation. */
document.addEventListener("click", (event) => {
  /* Reconnect drops only this device's local Pro trust, so the next refresh
     registers a fresh device chain. Nothing is revoked: a revoke would bump
     the account epoch and sign the phone out. */
  if (event.target instanceof Element && event.target.closest("#pro-reconnect")) {
    void proDisconnect().then(() => refreshEntitlement());
  }
});

/* The backdrop ends the attempt just like Escape and Not now. */
elements.signIn?.addEventListener("click", (event) => {
  if (event.target === elements.signIn) closeSignIn();
});

/* The link again, for a tab that was closed or lost. The attempt in flight
   keeps waiting either way; only the browser is asked to open once more. */
elements.signInReopen?.addEventListener("click", () => {
  const attempt = signInAttempt;
  void accountOauthReopen().then((result) => {
    if (!result.ok && attempt === signInAttempt) setSignInStatus("error", REOPEN_FAILED);
  });
});

elements.signInGithub?.addEventListener("click", () => void continueWith("github"));
elements.signInGoogle?.addEventListener("click", () => void continueWith("google"));
elements.signInMicrosoft?.addEventListener("click", () => void continueWith("azure"));

/* Settings' "Check for updates" and the banner: one wiring (settings.js). */
let announcedUpdate = null;
const runUpdateCheck = wireUpdates({ menu: elements.menuUpdate, banner: elements.updateBanner }, {
  // Feed a native announcement through the same controls without a network check.
  checkForUpdate: async () => announcedUpdate ?? await checkForUpdate(),
  openDownloadPage,
  installUpdate,
});

function showUpdate(update) {
  announcedUpdate = { ok: true, value: update };
  void runUpdateCheck(true);
  announcedUpdate = null;
}

const popovers = headerPopovers([
  { panel: elements.phonePopover, button: elements.phoneButton,
    onOpen: pairingPanelOpened, onClose: pairingPanelClosed },
]);

tabSwitcher({
  tabs: document.querySelectorAll('[role="tab"]'),
  panels: document.querySelectorAll('[role="tabpanel"]'),
});

for (const node of document.querySelectorAll("[data-copy]")) {
  const value = say(node.getAttribute("data-copy"));
  if (value) node.textContent = value;
}
for (const node of document.querySelectorAll("[data-copy-aria]")) {
  const value = say(node.getAttribute("data-copy-aria"));
  if (value) {
    node.setAttribute("aria-label", value);
    node.setAttribute("title", value);
  }
}
elements.usageConnect?.addEventListener("click", (event) => flow.open({ trigger: event.currentTarget }));
document.getElementById("pair-phone")?.addEventListener("click", (event) => {
  event.stopPropagation();
  elements.phoneButton?.click();
});

async function chooseSync(enabled) {
  accountRead += 1;
  elements.menuSync.disabled = elements.menuSyncOff.disabled = true;
  const result = await accountSetSync(enabled);
  if (result.ok) applyAccountState(result.value);
  else {
    // A refused write can leave sync on. Show what is actually saved.
    const saved = await accountStatus();
    if (saved.ok) applyAccountState(saved.value);
    else paintSyncChoice(elements.menuSync, elements.menuSyncLabel, elements.menuSyncOff, { syncUnreadable: true });
  }
  elements.menuSync.disabled = elements.menuSyncOff.disabled = false;
}
elements.menuSync?.addEventListener("change", () => void chooseSync(elements.menuSync.checked));
elements.menuSyncOff?.addEventListener("click", () => void chooseSync(false));

elements.menuWhatsNew = document.getElementById("menu-whats-new");
elements.menuWhatsNew?.addEventListener("click", () => { void openWhatsNew(); });

elements.menuLogout?.addEventListener("click", () => {
  signInAttempt += 1;
  /* The native command owns the whole sign out: it still needs the device id
     here to give this device's place back. */
  void accountLogout().then((result) => {
    if (result.ok) window.location.reload();
    else elements.menuBackend.textContent = "Could not sign out. Try again.";
  });
});



/* A purchase happens in a browser, so the window learns about it by coming
   back into focus. Refreshing then is the difference between "it worked" and
   "restart the app". */
window.addEventListener("focus", () => {
  void refresh();
  if (signInBusy || elements.menuSync.disabled) return;
  const attempt = signInAttempt;
  const read = ++accountRead;
  // Another window can change both the session and its sync choice.
  void accountStatus().then((result) => {
    if (read !== accountRead || attempt !== signInAttempt) return;
    if (result.ok) applyAccountState(result.value);
    if (signedIn) void refreshEntitlement();
  });
});

/* The three Settings blocks, mounted once the plan is read. */
const mountPlanCap = () => renderPlanCap(elements.planCapMount, { onChange: () => void refresh() });
void (async () => {
  await renderPro(elements.proMount);
  await renderSettings(elements.settingsMount);
  await mountPlanCap();
})();

/* One refresh repaints every control gated on the entitlement: the
   account cap, the plan card and the preset. */
window.addEventListener("openlimiter:pro-changed", () => {
  void mountPlanCap();
  void renderPro(elements.proMount);
  void renderSettings(elements.settingsMount);
  void refreshDesktopTrial({ signedIn, email: accountEmail });
});

/* ------------------------------------------------------------------ reading */

function collect(cacheRead, now) {
  if (!cacheRead.ok && cacheRead.reason !== BACKEND_ABSENT) {
    /* The scan and billing have their own results even when Usage cannot read. */
    return {
      snapshots: holdReadings(heldSnapshots, now, claudePoll === true),
      flags: inventory.flags, failures: [],
      cacheError: cacheRead.message === "cache_invalid" ? "cache_invalid" : "cache_unreadable",
    };
  }
  return projectReadings(cacheRead.ok ? cacheRead.value : null, now);
}

let refreshing = null;
let repaintAgain = false;
let selectedHomeProviders = [];
/* The rows on screen, held so a failed read can age them out by the one
   freshness policy rather than leave them frozen. */
let heldSnapshots = [];
let cacheError = null;
/* Everything else the list was last drawn from, so a failed read redraws the
   same tools with only the readings aged. */
let inventory = { flags: [], detections: null, connections: [], removed: [] };
let spendStatus = null;
let spendGeneration = 0, spendUnavailable = false;
let firstRun, homeRead = false, viewRevision = 0;
/* The direct Claude check setting: null until read, so no button flashes. */
let claudePoll = null;
/* The last change from this window stands, and the copy an older terminal
   runtime reads could not be written. */
let claudePollMirrorFailed = false;

/** One alert per failed provider, in the core's own sentence. */
function paintFailures(failures) {
  if (elements.failures === null) return;
  const rows = dedupeFailures(failures);
  elements.failures.hidden = rows.length === 0;
  elements.failures.replaceChildren(
    ...rows.map((failure) =>
      buildFailureRow(
        providerName(failure.provider),
        failureSentence[failure.category] ?? failure.category,
      ),
    ),
  );
}

function refresh() {
  if (refreshing) {
    repaintAgain = true;
    return refreshing;
  }
  refreshing = (async () => {
    try {
      do {
        repaintAgain = false;
        await repaintHome();
      } while (repaintAgain);
      return !cacheError;
    } finally {
      // Let go in the same step as the last look, so no request in between is lost.
      refreshing = null;
    }
  })();
  return refreshing;
}

async function repaintHome() {
  /* Shown until the first collect answers, then never again: a second wait is
     a repaint of numbers already on screen and must not blank them. */
  if (elements.loading !== null && heldSnapshots.length === 0 && drawnTools === "") elements.loading.hidden = false;
  try {
    const generation = spendGeneration;
    const cache = readCache();
    const rest = Promise.all([claudePollEnabled(), listDetectedProviders(), listConnections(), apiSpendStatus()]);
    const cacheRead = await cache;
    /* The published rows already passed the native Claude switch. Only a
       failed read needs the switch answer before we can reuse held rows. */
    const published = cacheRead.ok ? collect(cacheRead, new Date().toISOString()) : null;
    if (published?.revision < viewRevision) return;
    if (Number.isSafeInteger(published?.revision)) viewRevision = published.revision;
    if (published?.order || firstRun === undefined) await order.load(published?.order);
    if (firstRun === undefined && published?.snapshots.length) {
      const off = switchedOff(published.flags, readRemovedProviders());
      const rows = limitsModel(published.snapshots.filter((row) => !off.has(row.provider)), new Date().toISOString(), order.state);
      if (rows.length) {
        /* A signed out tool can precede a measured one in a custom order.
           Keep its slot until detection tells us which step to offer. */
        if (order.state.mode === "custom") {
          const codes = order.state.providers;
          const end = codes.indexOf(rows.at(-1).code);
          for (const code of codes.slice(0, end < 0 ? codes.length : end)) {
            if (!off.has(code) && !rows.some((row) => row.code === code)) rows.push({ code, name: providerName(code), windows: [] });
          }
        }
        elements.usageRows.dataset.pending = "";
        usageList.draw(rows, false);
        elements.loading.hidden = true;
      }
    }
    const [pollResult, detectionResult, connectionResult, spendResult] = await rest;
    claudePoll = pollResult.ok && typeof pollResult.value?.enabled === "boolean"
      ? pollResult.value.enabled
      : null;
    claudePollMirrorFailed = pollResult.ok && pollResult.value?.mirrorFailed === true;
    const now = new Date().toISOString();
    const collected = published ?? collect(cacheRead, now);
    const detections = detectionResult.ok ? detectionResult.value : null;
    const connections = connectionResult.ok ? normalizeConnectionList(connectionResult.value) : inventory.connections;
    const removed = readRemovedProviders();
    /* Displayable rows only: the active account, measured, fresh or held stale
       by the data rules. A provider a person removed stays off Home even if a
       writer still reports it. */
    const off = switchedOff(collected.flags, removed);
    const visible = collected.snapshots.filter((snapshot) => !off.has(snapshot.provider));
    const configuredProviders = homeProviders(readConfiguredProviders(), detections, connections, visible, removed);
    selectedHomeProviders = configuredProviders;
    const visibleFailures = collected.failures.filter((failure) =>
      configuredProviders.includes(failure.provider)
    );
    heldSnapshots = visible;
    cacheError = collected.cacheError;
    inventory = { flags: collected.flags, detections, connections, removed };
    if (generation === spendGeneration) {
      if (spendResult.ok) spendStatus = spendResult.value;
      spendUnavailable = !spendResult.ok;
    }
    homeRead = true;
    if (firstRun === undefined) firstRun = initFirstRun({ ...firstRunOptions, status: spendStatus }) ?? null;
    if (accountKnown && !configuredSynced) syncConfigured();
    flow.update({ ...inventory, snapshots: visible, status: spendStatus });
    paintKeys(now);
    paintTools(visible, now);
    if (cacheError && elements.refreshStatus) elements.refreshStatus.textContent = say("cacheUnreadable");
    else if (elements.refreshStatus?.textContent === say("cacheUnreadable")) elements.refreshStatus.textContent = "";
    paintFailures(visibleFailures);
  } catch (error) {
    /* A failed read keeps what the data rules still draw of the rows already
       on screen (fresh, or stale with its age), and says why in one sentence. */
    const now = new Date().toISOString();
    heldSnapshots = holdReadings(heldSnapshots, now, claudePoll === true);
    cacheError = error?.message === "cache_invalid" ? "cache_invalid" : "cache_unreadable";
    paintTools(heldSnapshots, now);
    if (elements.refreshStatus) elements.refreshStatus.textContent = say("cacheUnreadable");
  }
}

/* ------------------------------------------------------------ the one list */

let drawnUsage = "";
let drawnTools = "";
/* Which rows have their small menu open, kept across redraws. */
const openMenus = new Set();

/* The provider order the Usage list, the edge panel and the tray menu share,
   and the Usage list's grips (reorder.js). */
const order = createOrderStore({
  read: providerOrder,
  write: setProviderOrder,
  listen: (handler) => listen(ORDER_CHANGED_EVENT, handler),
});
useOrderStore(order);
let usageNotice = null;
const usageList = reorderList(document, elements.usageRows, {
  store: order,
  render: (model) => {
    renderLimits(document, elements.usageRows, model, { grips: true, handlers: toolHandlers });
    elements.usageRows.querySelector(".q-runtime-notice")?.remove();
    if (usageNotice !== null && model.some((row) => row.code === "CLAUDE")) elements.usageRows.append(usageNotice);
  },
});
/* Follow an order written here, in the edge panel or in Settings. */
order.subscribe(() => {
  if (firstRun !== undefined) void refresh();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") usageList.escape();
});

function openTool(code, trigger) {
  flow.open({ code, trigger });
}

const toolHandlers = { connect: openTool, check: openTool };

function paintTools(snapshots, now) {
  if (firstRun === undefined) return;
  const model = inventoryModel({
    snapshots,
    flags: inventory.flags,
    detections: inventory.detections,
    connections: inventory.connections,
    configured: readConfiguredProviders(),
    removed: inventory.removed,
    claude: flow.claude,
    progress: flow.progress,
    order: order.state,
  }, now);
  /* Redrawn only when something on it changed, so a step in flight keeps
     its button and its line. */
  const { usage, tools } = splitInventory(model);
  firstRun?.update({ detections: inventory.detections, model });
  hasBars = usage.some((tool) => tool.windows.length > 0);
  paintAccountOffer();
  /* A late runtime notice belongs below all the bars. */
  const runtimeNotice = claudeRuntimeNotice(flow.runtime);
  /* The order's generation too: a save that did not land redraws from the
     order on disk even where the model reads the same as the last drawn. */
  const usageKey = limitsKey(usage) + (runtimeNotice === null ? "" : "runtime notice") + "@" + order.generation;
  if (usageKey !== drawnUsage) {
    drawnUsage = usageKey;
    usageNotice = runtimeNotice;
    delete elements.usageRows.dataset.pending;
    usageList.draw(usage);
  } else {
    patchLimits(elements.usageRows, usage);
  }
  if (elements.usageEmpty !== null) elements.usageEmpty.hidden = cacheError !== null || usage.length !== 0 || !elements.spendSection.hidden;
  const key = limitsKey(tools) + JSON.stringify(inventory.connections.map(({ provider, id, accountAlias }) =>
    [provider, id, accountAlias]));
  if (key !== drawnTools) {
    drawnTools = key;
    renderLimits(document, elements.toolRows, tools, { handlers: toolHandlers, more: fillMore, opened: openMenus });
  } else {
    patchLimits(elements.toolRows, tools);
  }
  if (elements.loading !== null) elements.loading.hidden = true;
}

/* A press of Remove that waits four seconds for its second press. A refusal
   takes the label's place until the next press. */
function confirmButton(label, onConfirm) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "q-btn q-btn-ghost";
  button.textContent = label;
  let armed = null;
  button.addEventListener("click", async () => {
    if (armed === null) {
      button.textContent = say("removeConfirm");
      armed = window.setTimeout(() => {
        armed = null;
        button.textContent = label;
      }, 4_000);
      return;
    }
    window.clearTimeout(armed);
    armed = null;
    button.disabled = true;
    const result = await onConfirm();
    button.disabled = false;
    button.textContent = result.ok ? label : "Could not remove it. Try again.";
  });
  return button;
}

function moreLine(...children) {
  const line = document.createElement("div");
  line.className = "q-moreline";
  line.append(...children);
  return line;
}

function text(className, value) {
  const span = document.createElement("span");
  span.className = className;
  span.textContent = value;
  return span;
}

/**
 * A row's small menu: its switch, a fix for another account that needs one,
 * and Remove for a stored connection.
 */
function fillMore(tool, panel) {
  if (tool.code !== "MANUAL") {
    panel.append(moreLine(text("q-morelabel", say("showTool")),
      homeSelectionControl(tool.code, () => {}, document, setProviderEnabled, tool.name)));
  }
  if (tool.code === "CLAUDE") {
    const label = document.createElement("label");
    label.className = "q-morelabel";
    label.htmlFor = "claude-poll";
    label.textContent = say("showClaudeFable");
    const input = document.createElement("input");
    input.id = "claude-poll";
    input.type = "checkbox";
    input.role = "switch";
    input.setAttribute("aria-describedby", "claude-poll-note");
    input.checked = claudePoll === true;
    input.disabled = claudePoll === null;
    input.addEventListener("change", async () => {
      input.disabled = true;
      const result = await setClaudePollEnabled(input.checked);
      if (result.ok) claudePoll = input.checked;
      else input.checked = claudePoll === true;
      input.disabled = claudePoll === null;
      drawnTools = "";
      void refresh();
    });
    const note = text("q-morelabel", say("showClaudeFableNote"));
    note.id = "claude-poll-note";
    panel.append(moreLine(label, input), moreLine(note));
    if (claudePollMirrorFailed) panel.append(moreLine(text("q-morelabel", say("claudePollMirrorFailed"))));
  }
  for (const flag of tool.extra) {
    const route = ["CODEX", "ANTIGRAVITY", "OPENCODE", "CLAUDE"].includes(flag.provider) && flag.fixKind !== "open_app" ? "connect" : "rescan";
    const words = fixWords(flag, route);
    if (words.action === null) continue;
    const fix = document.createElement("button");
    fix.type = "button";
    fix.className = "q-btn q-btn-ghost";
    fix.textContent = say(words.action);
    fix.setAttribute("title", say(words.detail, { name: tool.name }));
    fix.addEventListener("click", () => openTool(tool.code, fix));
    panel.append(moreLine(text("q-morelabel", say(words.issue, { name: tool.name })), fix));
  }
  if (tool.code !== "OPENROUTER") {
    for (const record of inventory.connections.filter((item) => providerCode(item.provider) === tool.code)) {
      panel.append(moreLine(text("q-morelabel", String(record.accountAlias ?? tool.name)),
        confirmButton(say("removeTool"), async () => {
          const result = await disconnectProvider(record.id);
          if (result.ok) await refresh();
          return result;
        })));
    }
  }
}

/* ------------------------------------------------------------ the key rows */

let drawnKeys = "";
const keyHandlers = {
  markFor: officialMark,
  replace: (key, trigger) => flow.open({ key, trigger }),
  refresh: async (row) => {
    const result = row.kind === "quota" ? await refreshConnection(row.recordId) : await apiSpendRefresh(row.sourceId, true);
    await refresh();
    return result;
  },
  remove: async (row, deleteReadings) => {
    const result = row.kind === "quota" ? await disconnectProvider(row.recordId) : await apiSpendRemoveSource(row.sourceId, deleteReadings);
    await refresh();
    return result;
  },
};

function paintKeys(now) {
  const records = inventory.connections.filter((entry) => providerCode(entry.provider) === "OPENROUTER");
  const readings = heldSnapshots.filter((row) => row.provider === "OPENROUTER" && Number.isFinite(row.limitAmount));
  const opencode = inventory.connections.filter((entry) => providerCode(entry.provider) === "OPENCODE");
  const rows = keyRows({ status: spendStatus, opencode, openrouter: { records, readings } }, now);
  if (spendUnavailable) for (const row of rows) {
    if (row.kind === "spend" && row.state === "reading" && !row.badges.includes(KEYS_EN.unavailable)) row.badges.push(KEYS_EN.unavailable);
  }
  const key = JSON.stringify(rows);
  if (key === drawnKeys) return;
  renderKeys(document, elements.keyRows, rows, keyHandlers);
  const spendRows = rows.filter((row) => row.state === "reading" && (row.amount || row.cny));
  elements.spendSection.hidden = spendRows.length === 0;
  renderKeys(document, elements.spendRows, spendRows, keyHandlers, { readOnly: true });
  drawnKeys = key;
}

bindHomeRefresh({
  button: document.getElementById("home-refresh"),
  status: document.getElementById("home-refresh-status"),
  readNow: async () => {
    await refresh();
    return refreshHome(selectedHomeProviders);
  },
  repaint: async () => {
    if (refreshing) await refreshing;
    return refresh();
  },
});

/*
 * The theme, and the only thing this window persists.
 *
 * Dark is the default and the head script has already applied any stored
 * choice, so all this does is set the attribute the stylesheet keys off,
 * press the tile that was chosen and write the choice down, under the key the
 * site's own toggle uses.
 */
function setTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  for (const button of document.querySelectorAll("[data-theme-choice]")) {
    button.setAttribute("aria-pressed", String(button.getAttribute("data-theme-choice") === theme));
  }
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* Storage refused. The choice still applies to this window. */
  }
}
document.addEventListener("click", (event) => {
  const choice = event.target instanceof Element ? event.target.closest("[data-theme-choice]") : null;
  if (choice !== null) setTheme(choice.getAttribute("data-theme-choice") === "light" ? "light" : "dark");
});

const flow = initConnections({
  onMetersChanged: refresh,
  repaint: () => {
    if (inventory.detections || drawnTools) paintTools(heldSnapshots, new Date().toISOString());
  },
});

/* The agents section exists only while a session does. */
const disposeAgents = mountAgents(elements.agentsMount, {
  listen,
  markFor: officialMark,
  onCount: (count) => { elements.agentsSection.hidden = count === 0; },
});
window.addEventListener("beforeunload", disposeAgents, { once: true });

initPairing({ onSignIn: openSignIn });

void initWhatsNew().catch(() => {
  // Release notes must not prevent startup if the local resource is unavailable.
});

let configuredSynced = false;
function syncConfigured() {
  configuredSynced = true;
  void accountSyncConfiguredSnapshot(readConfiguredProviders());
}

/* The account is read once at launch: the menu, the phone panel, the plan
   and the offer under the first bar all wait on this answer. */
void accountStatus().then((result) => {
  if (!result.ok || signInBusy || elements.menuSync.disabled) return;
  if (!accountKnown) applyAccountState(result.value);
  if (homeRead && !configuredSynced) syncConfigured();
}, () => {});

const firstRunOptions = {
  setProviderEnabled,
  markFor: officialMark,
  limitRow,
  open: flow.open,
  scan: flow.scan,
  read: flow.read,
  changed: refresh,
  autostartFirstRun: autostartFirstRunComplete,
  onAutostartFailed: sayOnUsage,
  onContinue: refresh,
};
if (document.documentElement.dataset.firstRun === "pending") firstRun = initFirstRun(firstRunOptions) ?? null;

/* What went wrong outside the window's own controls, on the tab it opens to. */
function sayOnUsage(sentence) {
  if (elements.refreshStatus) elements.refreshStatus.textContent = sentence;
}

/* The tray's items land here. The browser on this computer is not the phone,
   so the phone item opens this window's own panel. */
void listen("open-phone-panel", () => {
  if (elements.phonePopover.hidden) elements.phoneButton.click();
}).catch(() => {});
void listen("trial-page-refused", () => {
  document.getElementById("tab-usage").click();
  sayOnUsage("Your browser did not open. Visit " + TRIAL_URL.replace("https://", "") + ".");
}).catch(() => {});

void followView(refresh);
void listen("update-available", ({ payload }) => showUpdate(payload))
  .catch(() => {}).then(() => runUpdateCheck(true));

window.addEventListener("openlimiter:providers-changed", (event) => {
  syncConfigured();
  if (!event.detail?.detected) void refresh();
});
let visualTimer;
function ageReadings() {
  window.clearTimeout(visualTimer);
  if (document.visibilityState !== "visible") return;
  visualTimer = window.setTimeout(() => {
    tickDesktopTrial();
    const now = new Date().toISOString();
    paintTools(heldSnapshots, now);
    paintKeys(now);
    ageReadings();
  }, 60_000);
}
document.addEventListener("visibilitychange", () => {
  ageReadings();
  if (document.visibilityState === "visible") {
    checkPlanEnd();
    void refresh();
  }
});
ageReadings();
