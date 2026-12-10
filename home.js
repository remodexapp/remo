"use strict";

const hero = document.querySelector("main > section");
const story = document.querySelector("#how-it-works");
const navbar = document.querySelector("[data-intro-nav]");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let pinnedWalkthrough;

function playHomeOpening() {
  const root = document.documentElement;
  if (root.dataset.homeOpening !== "waiting") return;
  if (!window.gsap || reducedMotion.matches || window.scrollY > 0) {
    delete root.dataset.homeOpening;
    return;
  }

  const openingMark = hero.querySelector(".home-opening-mark");
  const homeMark = hero.querySelector("[data-mark]");
  const glow = hero.querySelector(".hero-light");
  const field = hero.querySelector("[data-field]");
  const wordmark = hero.querySelector("[data-intro=wordmark]");
  const lines = [...hero.querySelectorAll("[data-intro=line]")];
  const details = [...hero.querySelectorAll("[data-intro=sub], [data-intro=cta], [data-intro=cue]")];
  const from = openingMark.getBoundingClientRect();
  const to = homeMark.getBoundingClientRect();
  const listeners = new AbortController();

  root.dataset.homeOpening = "playing";
  const opening = gsap.timeline({
    paused: true,
    onComplete() {
      delete root.dataset.homeOpening;
      gsap.set([openingMark, homeMark, glow, field, navbar, wordmark, ...lines, ...details], {
        clearProps: "opacity,visibility,transform"
      });
      listeners.abort();
    }
  });

  opening
    .fromTo(glow, {opacity: .24}, {opacity: 1, duration: .64, ease: "power2.out"}, 0)
    .to(openingMark, {
      x: to.left + to.width / 2 - from.left - from.width / 2,
      y: to.top + to.height / 2 - from.top - from.height / 2,
      scale: to.width / from.width,
      duration: .49,
      ease: "power2.inOut"
    }, .18)
    .to([navbar, field], {autoAlpha: 1, duration: .38, ease: "power2.out"}, .37)
    .fromTo(lines, {autoAlpha: 0, yPercent: 92}, {
      autoAlpha: 1, yPercent: 0, duration: .42, stagger: .065, ease: "power3.out"
    }, .42)
    .to(wordmark, {autoAlpha: 1, duration: .23, ease: "power2.out"}, .58)
    .set(homeMark, {autoAlpha: 1}, .67)
    .set(openingMark, {autoAlpha: 0}, .67)
    .fromTo(details, {autoAlpha: 0, y: 9}, {
      autoAlpha: 1, y: 0, duration: .28, stagger: .045, ease: "power2.out"
    }, .6);

  const finish = () => opening.progress(1);
  const options = {once: true, signal: listeners.signal};
  window.addEventListener("keydown", finish, options);
  window.addEventListener("pointerdown", finish, options);
  window.addEventListener("resize", finish, options);
  window.addEventListener("pagehide", finish, options);
  reducedMotion.addEventListener("change", finish, options);
  opening.play();
}

playHomeOpening();

function setUpMotion() {
  gsap.registerPlugin(ScrollTrigger);
  const media = gsap.matchMedia();
  // Parallax only moves the decorative stocks. Reading the page never depends on a timeline.
  media.add("(min-width: 1050px) and (pointer: fine) and (prefers-reduced-motion: no-preference)", () => {
    const layers = [...hero.querySelectorAll(".stock-bank")].map((bank, index) => ({
      distance: index ? 27 : 19,
      moveX: gsap.quickTo(bank, "x", {duration: .65, ease: "power2.out"}),
      moveY: gsap.quickTo(bank, "y", {duration: .65, ease: "power2.out"})
    }));
    let bounds, heroTop;
    const measure = () => {
      bounds = hero.getBoundingClientRect();
      heroTop = bounds.top + window.scrollY;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(hero);
    hero.addEventListener("pointerenter", measure);
    function followPointer(event) {
      if (event.pointerType !== "mouse") return;
      if (!bounds) measure();
      const x = (event.clientX - bounds.left) / bounds.width - .5;
      const y = (event.pageY - heroTop) / bounds.height - .5;
      layers.forEach(layer => {
        layer.moveX(x * layer.distance);
        layer.moveY(y * layer.distance);
      });
    }
    function centerLayers() {
      layers.forEach(layer => {
        layer.moveX(0);
        layer.moveY(0);
      });
    }
    hero.addEventListener("pointermove", followPointer);
    hero.addEventListener("pointerleave", centerLayers);
    return () => {
      hero.removeEventListener("pointermove", followPointer);
      hero.removeEventListener("pointerleave", centerLayers);
      hero.removeEventListener("pointerenter", measure);
      observer.disconnect();
    };
  });

  media.add("(min-width: 768px) and (min-height: 750px) and (prefers-reduced-motion: no-preference)", () => {
    story.classList.add("is-horizontal");
    const track = story.querySelector("[data-track]");
    const markers = [...story.querySelectorAll("[data-rail]")];
    const travel = () => Math.max(0, track.scrollWidth - document.documentElement.clientWidth);
    const distance = () => travel() + .35 * innerHeight;
    const walkthrough = {start: 0, end: 0};
    const timeline = gsap.timeline({paused: true})
      .fromTo(track, {x: 0}, {x: () => -travel(), duration: 1, ease: "none"}, 0)
      .fromTo(story.querySelector("[data-fill]"), {scaleX: 0}, {scaleX: 1, duration: 1, ease: "none"}, 0);
    let frame = 0, active = true;
    // Native sticky owns positioning; progress uses the actual document scroll position.
    const updateWalkthrough = () => {
      frame = 0;
      if (!active) return;
      const start = story.getBoundingClientRect().top + window.scrollY;
      const length = distance();
      walkthrough.start = start;
      walkthrough.end = start + length;
      const progress = Math.max(0, Math.min(1, (window.scrollY - start) / length));
      timeline.progress(progress);
      const current = Math.round(progress * (markers.length - 1));
      markers.forEach((node, i) => { node.dataset.on = String(i <= current); });
    };
    const queueWalkthrough = () => {
      if (active && !frame) frame = requestAnimationFrame(updateWalkthrough);
    };
    const measureWalkthrough = () => {
      if (!active || document.hidden) return;
      story.style.setProperty("--walkthrough-distance", distance() + "px");
      timeline.invalidate();
      queueWalkthrough();
    };
    pinnedWalkthrough = walkthrough;
    measureWalkthrough();
    window.addEventListener("scroll", queueWalkthrough, {passive: true});
    window.addEventListener("resize", measureWalkthrough);
    window.addEventListener("pageshow", measureWalkthrough);
    document.addEventListener("visibilitychange", measureWalkthrough);
    document.fonts.ready.then(measureWalkthrough);
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      timeline.revert();
      window.removeEventListener("scroll", queueWalkthrough);
      window.removeEventListener("resize", measureWalkthrough);
      window.removeEventListener("pageshow", measureWalkthrough);
      document.removeEventListener("visibilitychange", measureWalkthrough);
      pinnedWalkthrough = null;
      story.classList.remove("is-horizontal");
      story.style.removeProperty("--walkthrough-distance");
      markers.forEach(node => delete node.dataset.on);
    };
  });
}

const motionVisibility = new IntersectionObserver(entries => {
  for (const entry of entries) entry.target.toggleAttribute("data-motion-paused", !entry.isIntersecting);
});
motionVisibility.observe(hero);
const registry = document.querySelector("[data-feed-window]");
if (registry) motionVisibility.observe(registry);

const sectionVisibility = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    entry.target.classList.add("in-view");
    sectionVisibility.unobserve(entry.target);
  }
}, {threshold: .12});
document.querySelectorAll("[data-section-reveal]").forEach(heading => sectionVisibility.observe(heading));

if (window.gsap && window.ScrollTrigger) setUpMotion();
function updateNav() { navbar.classList.toggle("has-scrolled", window.scrollY > 18); }
window.addEventListener("scroll", updateNav, {passive: true});
updateNav();

document.querySelectorAll("a[href^='#']").forEach(link => {
  link.addEventListener("click", event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = document.getElementById(link.hash.slice(1));
    if (!target) return;
    event.preventDefault();
    const behavior = reducedMotion.matches ? "instant" : "smooth";
    if (link.hash === "#top") {
      window.scrollTo({top: 0, behavior});
    } else if (pinnedWalkthrough && (target === story || target.closest("[data-track]"))) {
      const cards = [...story.querySelectorAll("[data-track] > li")];
      const fraction = Math.max(0, cards.indexOf(target)) / (cards.length - 1);
      window.scrollTo({top: pinnedWalkthrough.start + fraction * (pinnedWalkthrough.end - pinnedWalkthrough.start), behavior});
    } else {
      target.scrollIntoView({behavior, block: "start"});
    }
    history.replaceState(null, "", link.hash);
  });
});

const hashField = document.getElementById("tx-hash");
hashField.addEventListener("input", () => { hashField.value = hashField.value.trim(); });

hashField.form.addEventListener("submit", event => {
  event.preventDefault();
  const hash = hashField.value.trim();
  if (/^0x[0-9a-f]{64}$/i.test(hash)) location.assign("https://elyscan.live/tx/" + hash);
});
