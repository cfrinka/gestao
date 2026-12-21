import { initializeApp, getApps } from "firebase/app";
import { getAuth, initializeAuth, inMemoryPersistence, signInWithEmailAndPassword, signOut, type Auth } from "firebase/auth";
import { firebaseConfig } from "./firebase";

/**
 * An administrator approving an action on someone else's session (Graci authorizing a sale
 * cancellation at Maria Eduarda's open register) signs in here: a second Firebase app whose login
 * lives only in memory. The person at the counter stays signed in, and nothing about the admin
 * is kept in the browser. The server checks the resulting ID token and accepts it only once.
 */
const APP_NAME = "admin-authorization";
let authorizerAuth: Auth | null = null;

function getAuthorizerAuth(): Auth {
  if (authorizerAuth) return authorizerAuth;
  const existing = getApps().find((app) => app.name === APP_NAME);
  // After a hot reload the app (and its in-memory auth) already exist; initializeAuth would throw.
  authorizerAuth = existing
    ? getAuth(existing)
    : initializeAuth(initializeApp(firebaseConfig, APP_NAME), { persistence: inMemoryPersistence });
  return authorizerAuth;
}

/** Signs the administrator in on the side and returns their ID token; their login is dropped right after. */
export async function getAdminAuthorizationToken(email: string, password: string): Promise<string> {
  const authorizer = getAuthorizerAuth();
  try {
    const credential = await signInWithEmailAndPassword(authorizer, email.trim(), password);
    return await credential.user.getIdToken();
  } finally {
    await signOut(authorizer).catch(() => {});
  }
}

/** What to tell the counter when the administrator's sign-in fails (Firebase's own text means nothing there). */
export function adminAuthorizationErrorMessage(error: unknown): string {
  const code = (error as { code?: string })?.code || "";
  switch (code) {
    case "auth/invalid-credential":
    case "auth/invalid-login-credentials":
    case "auth/wrong-password":
    case "auth/user-not-found":
    case "auth/invalid-email":
      return "E-mail ou senha do administrador incorretos. Confira e tente de novo.";
    case "auth/user-disabled":
      return "Este administrador foi desativado.";
    case "auth/too-many-requests":
      return "Muitas tentativas seguidas. Aguarde alguns minutos e tente de novo.";
    case "auth/network-request-failed":
      return "Sem conexão com a internet. Confira a rede e tente de novo.";
    default:
      return error instanceof Error ? error.message : "Não foi possível confirmar o administrador.";
  }
}
