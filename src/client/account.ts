import { useQuery } from "@tanstack/react-query";
import { accountSchema } from "../shared/account";
import { libraryRequest } from "./libraryRequest";

const key = "reader-account";
export const accountKey = ["account"];

function forget() {
  localStorage.clear();
  sessionStorage.clear();
}

/** On a shared Reader, drafts and places in this browser belong to one person. Clear them before another person's library opens. */
export async function prepareBrowser() {
  const account = await libraryRequest("/api/account", accountSchema).catch(() => null);
  if (!account?.hosted) return;
  // Back can bring a page from memory after its person signed out. Hide it and ask the server again.
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    document.documentElement.hidden = true;
    window.location.reload();
  });
  if (localStorage.getItem(key) === account.id) return;
  forget();
  localStorage.setItem(key, account.id);
}

export function useAccount() {
  const account = useQuery({
    queryKey: accountKey, queryFn: ({ signal }) => libraryRequest("/api/account", accountSchema, { signal }), retry: false, staleTime: Infinity,
  });
  return account.data?.hosted ? account.data : null;
}

export async function signOut() {
  const response = await fetch("/sign-out", { method: "POST" });
  if (!response.ok) throw new Error("Reader could not sign you out. Try again.");
  forget();
  window.location.replace("/sign-in");
}
