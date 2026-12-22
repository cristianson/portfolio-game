/**
 * Design District — 3D portfolio
 *
 * Top-level component for the GTA 3 inspired version of the portfolio.
 * Wires keyboard/touch input into the shared store, owns the UI state
 * (title, panel, pause menu, visited sections, street or gallery) and lays
 * out the HUD.
 */

"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useWebHaptics } from "web-haptics/react";
import { Scene } from "./scene";
import { daylightAt, localNow } from "./daylight";
import { isChristmas, seasonAt } from "./season";
import { createStore, type Location, type Phase } from "./store";
import { ROOM_ZONES, ZONES, type ZoneId } from "./world";
import { EXIT, GALLERY_SPAWN, SPOTS } from "./museum";
import { Radar } from "./radar";
import { AreaName, GallerySpotCard, HelpBox, Key, MissionPassed, PickupCard, Stats, TouchControls } from "./hud";
import { GALLERY, PROJECTS, SOCIALS } from "./content";
import { ContentPanel, PauseMenu } from "./panel";
import { TitleScreen } from "./title-screen";
import { sectionReached, trackEvent, trackLink, trackOnce } from "@/lib/analytics/track";

const VISITED_KEY = "design-district-visited";

/** How the stats name the sections that open as a page. */
const SECTION_IDS: Partial<Record<ZoneId, string>> = { ABOUT: "about", CASE_STUDIES: "case_studies", SOCIALS: "socials" };

type Via = "walk" | "menu";

const FADE_MS = 280;

function loadVisited(): Set<ZoneId> {
  try {
    const raw = localStorage.getItem(VISITED_KEY);
    const ids = raw ? (JSON.parse(raw) as ZoneId[]) : [];
    return new Set(ids.filter((id) => ZONES.some((z) => z.id === id)));
  } catch {
    return new Set();
  }
}

function saveVisited(visited: Set<ZoneId>) {
  try {
    localStorage.setItem(VISITED_KEY, JSON.stringify([...visited]));
  } catch {
    // Private mode etc. — progress just won't persist
  }
}

function useCompactLayout() {
  const [state, setState] = useState({ compact: false, touch: false });
  useEffect(() => {
    const touchQ = window.matchMedia("(pointer: coarse)");
    const narrowQ = window.matchMedia("(max-width: 767px)");
    const update = () => setState({ touch: touchQ.matches, compact: touchQ.matches || narrowQ.matches });
    update();
    touchQ.addEventListener("change", update);
    narrowQ.addEventListener("change", update);
    return () => {
      touchQ.removeEventListener("change", update);
      narrowQ.removeEventListener("change", update);
    };
  }, []);
  return state;
}

const MOVE_KEYS: Record<string, [number, number]> = {
  KeyW: [0, 1],
  ArrowUp: [0, 1],
  KeyS: [0, -1],
  ArrowDown: [0, -1],
  KeyA: [-1, 0],
  ArrowLeft: [-1, 0],
  KeyD: [1, 0],
  ArrowRight: [1, 0],
};

// If the 3D canvas hasn't started after this much *visible* time, assume the GPU can't run it.
// Only visible time counts: background tabs don't render, so the canvas can't start there.
const STARTUP_TIMEOUT_MS = 15000;
const STARTUP_TICK_MS = 500;

export default function DesignDistrict({ onFatal }: { onFatal?: () => void }) {
  const [store] = useState(createStore);
  const { trigger: haptic } = useWebHaptics();
  const { compact, touch } = useCompactLayout();

  const [ready, setReady] = useState(false);
  // The visitor's own clock drives the HUD time and day/night (daylight.ts)
  const [now, setNow] = useState(localNow);
  useEffect(() => {
    const id = setInterval(() => setNow(localNow()), 15000);
    return () => clearInterval(id);
  }, []);
  const daylight = daylightAt(now);
  const season = seasonAt(now);
  const christmas = isChristmas(now);
  const onSceneReady = useCallback(() => {
    setReady(true);
    trackOnce("ready", { ms: Math.round(performance.now()) });
  }, []);
  const clock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  useEffect(() => {
    if (ready || !onFatal) return;
    let visibleMs = 0;
    const id = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      visibleMs += STARTUP_TICK_MS;
      if (visibleMs >= STARTUP_TIMEOUT_MS) {
        clearInterval(id);
        onFatal();
      }
    }, STARTUP_TICK_MS);
    return () => clearInterval(id);
  }, [ready, onFatal]);
  const [phase, setPhaseState] = useState<Phase>("title");
  const [nearZone, setNearZone] = useState<ZoneId | null>(null);
  const [panelZone, setPanelZone] = useState<ZoneId | null>(null);
  const [nearPickup, setNearPickup] = useState<string | null>(null);
  // Client-only component, so localStorage can be read up front
  const [visited, setVisited] = useState<Set<ZoneId>>(loadVisited);
  const [passed, setPassed] = useState<ZoneId | null>(null);
  const [introHelp, setIntroHelp] = useState(false);
  const [areaName, setAreaName] = useState<string | null>(null);
  const [location, setLocation] = useState<Location>("street");
  const [nearSpot, setNearSpot] = useState<string | null>(null);
  const [fading, setFading] = useState(false);
  const areaTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const passedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** When the visitor walked into the gallery (for the time spent inside). */
  const galleryAt = useRef(0);

  // `?debug` exposes the store for poking at things from the console
  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("debug")) {
      (window as unknown as { __dd: typeof store }).__dd = store;
    }
  }, [store]);

  const setPhase = useCallback(
    (p: Phase) => {
      if (p === "menu" && store.phase !== "menu") trackEvent("menu_open");
      store.phase = p;
      if (p !== "play") {
        store.input.jx = store.input.jy = 0;
      }
      setPhaseState(p);
    },
    [store]
  );

  const showAreaName = useCallback((name: string) => {
    setAreaName(name);
    clearTimeout(areaTimer.current);
    areaTimer.current = setTimeout(() => setAreaName(null), 4000);
  }, []);

  const start = useCallback(() => {
    trackEvent("start");
    setPhase("play");
    setIntroHelp(true);
    showAreaName("Design District");
    setTimeout(() => setIntroHelp(false), 12000);
  }, [setPhase, showAreaName]);

  const openZone = useCallback(
    (zone: ZoneId, via: Via) => {
      const section = SECTION_IDS[zone];
      if (section) trackEvent("section_open", { section, via });
      sectionReached(zone);
      setPanelZone(zone);
      setPhase("panel");
      setIntroHelp(false);
      haptic("medium");
    },
    [setPhase, haptic]
  );

  /** First visit to a section pays out the MISSION PASSED splash. */
  const markVisited = useCallback(
    (zone: ZoneId) => {
      if (visited.has(zone)) return;
      const next = new Set(visited).add(zone);
      setVisited(next);
      saveVisited(next);
      setPassed(zone);
      // The splash takes the help box's place so the two never overlap
      setIntroHelp(false);
      haptic("success");
      clearTimeout(passedTimer.current);
      passedTimer.current = setTimeout(() => setPassed(null), 3500);
    },
    [visited, haptic]
  );

  /** Fade to black, move between the street and the gallery, fade back in. */
  const travel = useCallback(
    (to: Location, via: Via = "walk") => {
      if (store.travelling || store.location === to) return;
      store.travelling = true;
      if (to === "gallery") {
        trackEvent("gallery_enter", { via });
        sectionReached("PROJECTS");
        galleryAt.current = performance.now();
      } else {
        trackEvent("gallery_exit", { secs: Math.round((performance.now() - galleryAt.current) / 1000) });
      }
      store.input.jx = store.input.jy = 0;
      setFading(true);
      setIntroHelp(false);
      haptic("medium");
      setTimeout(() => {
        const p = store.player;
        if (to === "gallery") {
          Object.assign(p, { x: GALLERY_SPAWN.x, z: GALLERY_SPAWN.z, heading: GALLERY_SPAWN.heading, speed: 0 });
          store.camYaw = GALLERY_SPAWN.heading;
        } else {
          // Out on the sidewalk just past the door, looking up the street: facing the road would
          // squeeze the camera against the building's wall
          const zone = ZONES.find((z) => z.id === "PROJECTS")!;
          Object.assign(p, { x: zone.x + 0.9, z: zone.z + 2.2, heading: 0, speed: 0 });
          store.camYaw = 0;
        }
        store.location = to;
        store.snapCamera = true;
        store.nearZone = null;
        store.nearSpot = null;
        setNearZone(null);
        setNearSpot(null);
        setNearPickup(null);
        setLocation(to);
        setTimeout(() => {
          store.travelling = false;
          setFading(false);
          if (to === "gallery") {
            showAreaName(GALLERY.name);
            markVisited("PROJECTS");
          } else {
            showAreaName("Design District");
          }
        }, 60);
      }, FADE_MS);
    },
    [store, haptic, showAreaName, markVisited]
  );

  /** Pause menu: rooms you walk into, everything else opens its panel. */
  const selectZone = useCallback(
    (zone: ZoneId) => {
      if (ROOM_ZONES.includes(zone)) {
        setPhase("play");
        travel("gallery", "menu");
      } else openZone(zone, "menu");
    },
    [setPhase, travel, openZone]
  );

  const closePanel = useCallback(() => {
    const zone = panelZone;
    setPanelZone(null);
    setPhase("play");
    if (zone) markVisited(zone);
  }, [panelZone, setPhase, markVisited]);

  const interact = useCallback(() => {
    if (store.phase !== "play" || store.travelling) return;
    const spot = SPOTS.find((s) => s.id === store.nearSpot);
    if (spot?.painting?.project !== undefined) {
      const project = PROJECTS[spot.painting.project];
      trackLink("project_click", { project: project.title, from: "gallery" });
      window.open(project.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (spot?.kind === "guestbook") {
      trackLink("social_click", { network: "LinkedIn", from: "guestbook" });
      window.open(SOCIALS.find((s) => s.name === "LinkedIn")!.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (spot?.kind === "exit") {
      travel("street");
      return;
    }
    if (store.nearZone && ROOM_ZONES.includes(store.nearZone)) travel("gallery");
    else if (store.nearZone) openZone(store.nearZone, "walk");
    else if (store.nearPickup) {
      const social = SOCIALS.find((s) => s.name === store.nearPickup);
      if (social) {
        trackLink("social_click", { network: social.name, from: "pickup" });
        window.open(social.url, "_blank", "noopener,noreferrer");
      }
    }
  }, [store, openZone, travel]);

  // Grabbing any social pickup counts as finding the Socials section
  const onPickupChange = useCallback(
    (name: string | null) => {
      setNearPickup(name);
      if (!name) return;
      trackOnce("pickup_near", { network: name });
      sectionReached("SOCIALS");
      haptic("nudge");
      markVisited("SOCIALS");
    },
    [haptic, markVisited]
  );

  const onZoneChange = useCallback(
    (zone: ZoneId | null) => {
      setNearZone(zone);
      if (zone) haptic("selection");
    },
    [haptic]
  );

  const onSpotChange = useCallback(
    (id: string | null) => {
      setNearSpot(id);
      if (!id) return;
      haptic("selection");
      const spot = SPOTS.find((s) => s.id === id);
      if (spot?.painting?.project !== undefined) trackOnce("painting_near", { project: PROJECTS[spot.painting.project].title });
      else if (spot?.kind === "soon") trackOnce("soon_near");
      else if (spot?.kind === "guestbook") trackOnce("guestbook_near");
      else if (spot?.kind === "guard") trackOnce("guard_talk");
    },
    [haptic]
  );

  // Keyboard
  useEffect(() => {
    const pressed = new Set<string>();
    const sync = () => {
      let x = 0;
      let y = 0;
      pressed.forEach((code) => {
        const v = MOVE_KEYS[code];
        if (v) {
          x += v[0];
          y += v[1];
        }
      });
      store.input.kx = Math.max(-1, Math.min(1, x));
      store.input.ky = Math.max(-1, Math.min(1, y));
      store.input.sprint = pressed.has("ShiftLeft") || pressed.has("ShiftRight");
    };
    const down = (e: KeyboardEvent) => {
      const isAction = e.code === "Enter" || e.code === "Space" || e.code === "KeyE";
      // Only steal arrows / space while walking; in panels and the menu they scroll and press buttons
      const steering = store.phase === "play" || store.phase === "title";
      if (steering && (MOVE_KEYS[e.code] || e.code === "Space")) e.preventDefault();
      if (store.phase === "title") {
        if (ready && (e.code === "Enter" || e.code === "Space")) start();
        return;
      }
      if (e.code === "Escape") {
        if (store.phase === "panel") closePanel();
        else if (store.phase === "menu") setPhase("play");
        else if (store.phase === "play") setPhase("menu");
        return;
      }
      if (store.phase === "play" && isAction && !e.repeat) {
        // At a marker Enter belongs to it, not to a HUD button that still has focus
        if (store.nearZone || store.nearSpot === "exit") e.preventDefault();
        interact();
        return;
      }
      if (store.phase === "play" && MOVE_KEYS[e.code]) trackOnce("first_move", { input: "keyboard" }, "first_move");
      pressed.add(e.code);
      sync();
    };
    const up = (e: KeyboardEvent) => {
      pressed.delete(e.code);
      sync();
    };
    const blur = () => {
      pressed.clear();
      sync();
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, [store, ready, start, closePanel, interact, setPhase]);

  /** The marker you're standing in, on the street or by the gallery door. */
  const zone = ZONES.find((z) => z.id === nearZone);
  const marker = zone
    ? { color: zone.color, verb: "visit", label: zone.label }
    : nearSpot === "exit"
      ? { color: EXIT.color, verb: "go back to", label: "the street" }
      : null;
  const playing = phase === "play";

  let help: React.ReactNode = null;
  if (playing && marker) {
    help = (
      <>
        {touch ? "Tap" : "Press"} <Key>ENTER</Key> to {marker.verb} <span style={{ color: marker.color }}>{marker.label}</span>.
      </>
    );
  } else if (playing && introHelp) {
    help = (
      <>
        Explore the street. The glowing markers lead to my <span className="text-[#ff4fa3]">About Me</span>,{" "}
        <span className="text-[#ffb020]">Case Studies</span> and <span className="text-[#b36bff]">Built Projects</span>.
        Grab the spinning pickups to find my <span className="text-[#3ddc84]">Socials</span>.
        <span className="block mt-1.5 text-white/70 font-medium">
          {touch ? "Use the joystick to move, drag the street to look around." : <>Use <Key>WASD</Key> or arrows to move, <Key>Shift</Key> to sprint, drag to look around.</>}
        </span>
      </>
    );
  }

  return (
    <div className="fixed inset-0 overflow-hidden bg-black select-none touch-none overscroll-none">
      <Scene
        store={store}
        onZoneChange={onZoneChange}
        onPickupChange={onPickupChange}
        onSpotChange={onSpotChange}
        onReady={onSceneReady}
        location={location}
        daylight={daylight}
        season={season}
        christmas={christmas}
      />

      {phase === "title" && <TitleScreen ready={ready} isTouch={touch} onStart={start} />}

      {phase !== "title" && (
        <div className="absolute inset-0 z-20 pointer-events-none">
          {/* Top row */}
          <div className="absolute inset-x-0 top-0 flex items-start justify-between gap-3 px-3 md:px-5 pt-[max(12px,env(safe-area-inset-top))]">
            <div>{compact ? <Radar store={store} className="w-[92px] h-[92px]" /> : <HelpBox>{help}</HelpBox>}</div>
            <button
              onClick={() => setPhase("menu")}
              className={`pointer-events-auto absolute bg-black/70 text-white font-gta text-[15px] tracking-wider px-3 py-1 border-2 border-black hover:text-[#f0b53b] ${compact ? "left-3 top-[calc(max(12px,env(safe-area-inset-top))+100px)]" : "left-1/2 -translate-x-1/2 top-[max(12px,env(safe-area-inset-top))]"}`}
            >
              {compact ? "MENU" : "ESC · MENU"}
            </button>
            <Stats visited={visited} compact={compact} clock={clock} />
          </div>

          {compact && help && (
            <div className="absolute left-3 right-3 top-[calc(max(12px,env(safe-area-inset-top))+140px)]">
              <HelpBox>{help}</HelpBox>
            </div>
          )}

          {!compact && <Radar store={store} className="absolute left-6 bottom-6 w-[170px] h-[170px]" />}

          <div className={`absolute ${compact ? "inset-x-0 bottom-[190px] flex justify-center" : "right-8 bottom-6"}`}>
            <AreaName name={areaName} show={Boolean(areaName) && playing} />
          </div>

          <MissionPassed zone={passed} allDone={visited.size === ZONES.length} />

          {playing && nearPickup && <PickupCard name={nearPickup} touch={touch} compact={compact} />}

          {playing && nearSpot && <GallerySpotCard id={nearSpot} touch={touch} compact={compact} />}

          {touch && playing && <TouchControls store={store} enterColor={marker?.color ?? null} onInteract={interact} />}
        </div>
      )}

      {panelZone && <ContentPanel zone={panelZone} onClose={closePanel} />}
      {phase === "menu" && (
        <PauseMenu visited={visited} isTouch={touch} onSelect={selectZone} onResume={() => setPhase("play")} />
      )}

      {/* Fade between the street and an interior */}
      <div
        className="absolute inset-0 z-30 bg-black pointer-events-none transition-opacity ease-in-out"
        style={{ opacity: fading ? 1 : 0, transitionDuration: `${FADE_MS}ms` }}
        aria-hidden
      />
    </div>
  );
}
