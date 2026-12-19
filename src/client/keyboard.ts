import { useEffect } from "react";
import { navigate } from "./navigation";

export const readerNavigationShortcuts = [
  { code: "KeyH", key: "H", destination: "/", label: "Open Home" },
  { code: "KeyL", key: "L", destination: "/library", label: "Open Library" },
  { code: "KeyP", key: "P", destination: "/projects", label: "Open Projects" },
  { code: "KeyU", key: "U", destination: "/settings?tab=ai&usage=details", label: "Open Usage" },
  { code: "KeyS", key: "S", destination: "/settings", label: "Open Settings" },
] as const;

function isEditing(target: EventTarget | null) {
  return target instanceof Element && (
    (target instanceof HTMLElement && target.isContentEditable)
    || !!target.closest("input, textarea, select, [role='textbox']")
  );
}

export function useReaderShortcuts() {
  useEffect(() => {
    // ⌘, opens Settings, as in other Mac apps (M86); Ctrl+, elsewhere. The Mac app's menu shows it and leaves the key here.
    const mac = /Mac/.test(navigator.platform);
    function handleSettingsKey(event: KeyboardEvent) {
      if (event.key !== "," || event.altKey || event.shiftKey || event.isComposing || event.defaultPrevented) return;
      if (!(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
      event.preventDefault();
      if ((window.location.pathname.replace(/\/$/, "") || "/") !== "/settings") navigate("/settings");
    }
    window.addEventListener("keydown", handleSettingsKey);
    const stopMenu = (window as unknown as { readerApp?: { onOpen?: (listener: (screen: "settings") => void) => (() => void) | void } })
      .readerApp?.onOpen?.(() => navigate("/settings"));

    function handleKey(event: KeyboardEvent) {
      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.isComposing
        || event.defaultPrevented || event.repeat || isEditing(event.target) || document.querySelector("dialog[open]")) return;

      if (event.code === "KeyF") {
        const search = document.getElementById("library-search");
        if (search) {
          event.preventDefault();
          search.focus();
        }
        return;
      }

      const shortcut = readerNavigationShortcuts.find(({ code }) => code === event.code);
      if (!shortcut) return;
      event.preventDefault();
      const current = window.location.pathname.replace(/\/$/, "") || "/";
      if (current !== shortcut.destination) navigate(shortcut.destination);
    }

    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("keydown", handleSettingsKey);
      stopMenu?.();
    };
  }, []);
}
