import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { readModelSettings, updateModelSettings } from "./settings.js";
import { clearCredential, readCredential, saveCredential, type ChatGPTCredential } from "./secure-store.js";

const AUTH = "https://auth.openai.com/api/accounts";
const RESOURCE = "https://api.openai.com/v1";
const REQUIRED_SCOPES = ["chatgpt.tokens.use.direct", "resource.invoke"];
type PendingAuth = { nonce: string; verifier: string; redirectUri: string; clientId: string; createdAt: number };
const pending = new Map<string, PendingAuth>();
let refreshPromise: Promise<string> | undefined;
const hasPlanScopes = (scopes: string[] = []) => REQUIRED_SCOPES.every(scope => scopes.includes(scope));

export async function chatGPTStatus() {
  try {
    const credential = await readCredential();
    if (!credential) return { state: "signed_out", signedIn: false, modelAccessEnabled: false, email: null, issue: null };
    const modelAccessEnabled = hasPlanScopes(credential.scopes) && Boolean(credential.access_token);
    return { state: modelAccessEnabled ? "model_access_enabled" : "signed_in", signedIn: true, modelAccessEnabled, email: credential.email ?? null, issue: modelAccessEnabled ? null : "ChatGPT plan-usage scopes were not granted. Reauthorize to enable model access." };
  } catch {
    return { state: "storage_unavailable", signedIn: false, modelAccessEnabled: false, email: null, issue: "Protected Windows credential storage is unavailable." };
  }
}

export async function startChatGPTAuthorization(port: number): Promise<string> {
  const settings = await readModelSettings();
  const saved = await readCredential().catch(() => null);
  const clientId = saved?.client_id ?? settings.chatgptClientId ?? "dynamic_agent_client";
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const redirectUri = `http://127.0.0.1:${port}/auth/callback`;
  pending.clear();
  pending.set(state, { nonce, verifier, redirectUri, clientId, createdAt: Date.now() });
  const query = new URLSearchParams({
    client_id: clientId,
    ext_agent_host_id: settings.hostId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    resource: RESOURCE,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: challenge
  });
  if (clientId === "dynamic_agent_client") query.set("agent_name_hint", "GateCarry Airport Baggage Delivery");
  if (saved?.id_token) query.set("id_token_hint", saved.id_token);
  if (saved?.email) query.set("login_hint", saved.email);
  return `${AUTH}/authorize?${query.toString()}`;
}

export async function completeChatGPTAuthorization(params: { code?: string; state?: string; clientId?: string; error?: string }): Promise<string> {
  const attempt = params.state ? pending.get(params.state) : undefined;
  if (!attempt || Date.now() - attempt.createdAt > 10 * 60_000) throw new Error("This sign-in attempt expired. Return to Settings and choose Continue with ChatGPT again.");
  pending.delete(params.state!);
  if (params.error) throw new Error(params.error === "access_denied" ? "ChatGPT sign-in was cancelled or plan usage was not approved." : `ChatGPT sign-in returned ${params.error}.`);
  if (!params.code) throw new Error("The ChatGPT callback did not include an authorization code.");
  const clientId = params.clientId || attempt.clientId;
  if (attempt.clientId !== "dynamic_agent_client" && clientId !== attempt.clientId) throw new Error("The callback returned a different ChatGPT registration than the saved account.");
  if (attempt.clientId === "dynamic_agent_client" && (!clientId || clientId === "dynamic_agent_client")) throw new Error("ChatGPT did not return an issued client ID; registration did not finish.");

  const form = new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code: params.code, code_verifier: attempt.verifier, redirect_uri: attempt.redirectUri, resource: RESOURCE });
  const tokenResponse = await fetch(`${AUTH}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
  if (!tokenResponse.ok) throw new Error(`ChatGPT token exchange failed (HTTP ${tokenResponse.status}). Start a fresh sign-in.`);
  const tokens = await tokenResponse.json() as Record<string, unknown>;
  const idToken = String(tokens.id_token ?? "");
  if (!idToken) throw new Error("ChatGPT did not return an ID token.");

  const discoveryResponse = await fetch("https://auth.openai.com/.well-known/openid-configuration");
  if (!discoveryResponse.ok) throw new Error("Could not load ChatGPT OpenID configuration.");
  const discovery = await discoveryResponse.json() as { issuer: string; jwks_uri: string };
  const keySet = createRemoteJWKSet(new URL(discovery.jwks_uri));
  const verified = await jwtVerify(idToken, keySet, { issuer: discovery.issuer, audience: clientId });
  if (verified.payload.nonce !== attempt.nonce) throw new Error("ChatGPT ID token nonce validation failed.");

  const existing = await readCredential().catch(() => null);
  if (existing?.client_id === clientId && existing.subject !== verified.payload.sub) throw new Error("This ChatGPT registration belongs to another account; existing credentials were kept.");
  const scopes = String(tokens.scope ?? "").split(/\s+/).filter(Boolean);
  const credential: ChatGPTCredential = {
    client_id: clientId,
    subject: String(verified.payload.sub ?? ""),
    email: typeof verified.payload.email === "string" ? verified.payload.email : undefined,
    issuer: discovery.issuer,
    id_token: idToken,
    access_token: typeof tokens.access_token === "string" ? tokens.access_token : undefined,
    refresh_token: typeof tokens.refresh_token === "string" ? tokens.refresh_token : undefined,
    token_type: String(tokens.token_type ?? "Bearer"),
    expires_at: Date.now() / 1000 + Number(tokens.expires_in ?? 0),
    scopes,
    saved_at: new Date().toISOString()
  };
  await saveCredential(credential);
  await updateModelSettings({ chatgptClientId: clientId });
  return hasPlanScopes(scopes) && credential.access_token ? "ChatGPT signed in; plan model access is enabled." : "Signed in, but plan-usage scopes were not granted. Reauthorize to enable model access.";
}

export async function chatGPTAccessToken(): Promise<string> {
  const credential = await readCredential();
  if (!credential) throw new Error("ChatGPT is signed out. Open Settings and choose Continue with ChatGPT.");
  if (!hasPlanScopes(credential.scopes)) throw new Error("ChatGPT plan usage is not authorized. Reauthorize and grant the Responses API scopes.");
  if (credential.access_token && credential.expires_at > Date.now() / 1000 + 90) return credential.access_token;
  if (!refreshPromise) refreshPromise = refresh(credential).finally(() => { refreshPromise = undefined; });
  return refreshPromise;
}

async function refresh(old: ChatGPTCredential): Promise<string> {
  if (!old.refresh_token) throw new Error("ChatGPT access expired. Sign in again.");
  const form = new URLSearchParams({ grant_type: "refresh_token", client_id: old.client_id, refresh_token: old.refresh_token, resource: RESOURCE });
  const response = await fetch(`${AUTH}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
  if (!response.ok) throw new Error(`ChatGPT token refresh failed (HTTP ${response.status}). Sign in again.`);
  const body = await response.json() as Record<string, unknown>;
  const next: ChatGPTCredential = {
    ...old,
    access_token: typeof body.access_token === "string" ? body.access_token : old.access_token,
    refresh_token: typeof body.refresh_token === "string" ? body.refresh_token : old.refresh_token,
    id_token: typeof body.id_token === "string" ? body.id_token : old.id_token,
    expires_at: Date.now() / 1000 + Number(body.expires_in ?? 0),
    scopes: typeof body.scope === "string" ? body.scope.split(/\s+/).filter(Boolean) : old.scopes,
    saved_at: new Date().toISOString()
  };
  await saveCredential(next);
  if (!next.access_token) throw new Error("ChatGPT refresh did not return an access token.");
  return next.access_token;
}

export async function listChatGPTModels(): Promise<{ id: string; name: string }[]> {
  const token = await chatGPTAccessToken();
  const response = await fetch("https://api.openai.com/v1/models", { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`ChatGPT model catalog request failed (HTTP ${response.status}).`);
  const payload = await response.json() as { models?: { slug?: string; display_name?: string; visibility?: string }[] };
  return (payload.models ?? []).filter(item => item.slug && item.visibility === "list").map(item => ({ id: item.slug!, name: item.display_name ?? item.slug! }));
}

export async function signOutChatGPT(): Promise<{ revoked: boolean; message: string }> {
  const credential = await readCredential();
  if (!credential) return { revoked: true, message: "Already signed out." };
  let revoked = false;
  let message = "";
  try {
    if (!credential.refresh_token) throw new Error("No renewable token is available");
    const discoveryResponse = await fetch("https://auth.openai.com/.well-known/openid-configuration");
    if (!discoveryResponse.ok) throw new Error("OpenID configuration unavailable");
    const discovery = await discoveryResponse.json() as { revocation_endpoint: string };
    const form = new URLSearchParams({ token: credential.refresh_token, token_type_hint: "refresh_token", client_id: credential.client_id });
    const response = await fetch(discovery.revocation_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
    revoked = response.status === 200;
    if (!revoked) message = `Remote revocation was not confirmed (HTTP ${response.status}).`;
  } catch (error) { message = `Remote revocation was not confirmed (${error instanceof Error ? error.message : "network error"}).`; }
  await clearCredential();
  return { revoked, message: revoked ? "ChatGPT renewable session revoked." : `${message} Local credentials were cleared; you can disconnect the app in ChatGPT Settings.` };
}

export async function chatGPTConnectionDetails() {
  const status = await chatGPTStatus();
  return { ...status, usageUrl: "https://chatgpt.com/settings/usage" };
}
