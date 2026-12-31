// Literacy marketing site: small progressive enhancements. The page works without this file.
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const darkScheme = matchMedia("(prefers-color-scheme: dark)");
  const platform = navigator.userAgentData?.platform || navigator.platform;
  const apple = /Mac|iPhone|iPad|iPod/i.test(platform);
  const modifier = apple ? "⌘" : "Ctrl";
  for (const key of $$("[data-modifier]")) key.textContent = modifier;

  // Header border once the page scrolls
  const header = $(".site-header");
  const onScroll = () => header.classList.toggle("scrolled", scrollY > 8);
  addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  // Close the small-screen menu after picking a link
  const menu = $(".nav-menu");
  menu?.addEventListener("click", (e) => {
    if (e.target.closest("a")) menu.open = false;
  });
  document.addEventListener("click", (e) => {
    if (menu?.open && !menu.contains(e.target)) menu.open = false;
  });

  // Without JavaScript the release link offers all platforms.
  $("#desktop-release").replaceWith($("#installer-options").content);

  // Database view and desktop platform tabs (WAI-ARIA tabs pattern)
  for (const tablist of $$('[role="tablist"]')) {
    const tabs = $$('[role="tab"]', tablist);
    const select = (tab, focus) => {
      for (const t of tabs) {
        const on = t === tab;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        document.getElementById(t.getAttribute("aria-controls")).hidden = !on;
      }
      if (focus) tab.focus();
    };
    tabs.forEach((tab, i) => {
      tab.addEventListener("click", () => select(tab));
      tab.addEventListener("keydown", (e) => {
        const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        select(tabs[(next + tabs.length) % tabs.length], true);
      });
    });
  }

  // Suggest an OS only. Browsers can misreport the processor.
  if (/^Win/i.test(platform)) $("#os-win")?.click();
  if (/^Linux/i.test(platform) && !/Android/i.test(navigator.userAgent)) $("#os-linux")?.click();

  // Looping videos over their poster: play only while on screen, and not at all if the
  // reader asked for less motion (then a Play button starts them).
  for (const box of $$(".media[data-video-light]")) {
    const video = document.createElement("video");
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = "none";
    video.setAttribute("aria-hidden", "true");
    video.tabIndex = -1;
    const pick = () => (darkScheme.matches ? box.dataset.videoDark : box.dataset.videoLight);
    video.src = pick();
    box.appendChild(video);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "play";
    box.appendChild(btn);
    let userPaused = reduceMotion.matches;
    let visible = false;
    const render = () => {
      const playing = !video.paused;
      btn.innerHTML = `<svg aria-hidden="true"><use href="#${playing ? "i-pause" : "i-play"}"/></svg>${playing ? "Pause" : "Play"}`;
      btn.setAttribute("aria-label", playing ? "Pause the recording" : "Play the recording");
    };
    const sync = () => {
      if (visible && !userPaused) video.play().catch(() => {});
      else video.pause();
    };
    video.addEventListener("playing", () => {
      box.classList.add("playing");
      render();
    });
    video.addEventListener("pause", render);
    btn.addEventListener("click", () => {
      userPaused = !video.paused;
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    });
    darkScheme.addEventListener("change", () => {
      box.classList.remove("playing");
      video.src = pick();
      sync();
    });
    new IntersectionObserver(
      ([entry]) => {
        visible = entry.isIntersecting;
        sync();
      },
      { threshold: 0.35 },
    ).observe(box);
    render();
  }

  // Light and dark comparison slider
  for (const box of $$(".compare-theme")) {
    const range = $("input", box);
    const set = () => box.style.setProperty("--split", `${range.value}%`);
    range.addEventListener("input", set);
    set();
  }

  // Copy buttons
  for (const btn of $$("[data-copy]")) {
    btn.addEventListener("click", async () => {
      const label = $("span", btn);
      try {
        await navigator.clipboard.writeText(btn.dataset.copy);
        label.textContent = "Copied";
      } catch {
        label.textContent = `Press ${modifier}+C`;
      }
      setTimeout(() => (label.textContent = "Copy"), 1800);
    });
  }
})();
