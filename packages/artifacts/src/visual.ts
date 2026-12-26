import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import type { VisualValidationResult } from "@ldca/contracts";

function findPlaywrightCachedBrowser(): string | null {
  const roots: string[] = [];
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    roots.push(path.join(process.env.LOCALAPPDATA, "ms-playwright"));
  } else if (process.platform === "darwin") {
    roots.push(path.join(os.homedir(), "Library", "Caches", "ms-playwright"));
  } else {
    roots.push(path.join(os.homedir(), ".cache", "ms-playwright"));
  }

  for (const root of roots) {
    if (!existsSync(root)) continue;
    const dirs = readdirSync(root)
      .filter((d) => d.startsWith("chromium_headless_shell-") || d.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidates = [
        path.join(root, dir, "chrome-win", "chrome.exe"),
        path.join(root, dir, "chrome-headless-shell-win64", "chrome-headless-shell.exe"),
        path.join(root, dir, "chrome-win64", "chrome.exe"),
        path.join(root, dir, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
        path.join(root, dir, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
        path.join(root, dir, "chrome-linux", "chrome"),
        path.join(root, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"),
      ];
      for (const c of candidates) {
        if (existsSync(c)) return c;
      }
    }
  }
  return null;
}

export function detectBrowserExecutable(explicitPath?: string): string | null {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  const override = process.env.LDCA_BROWSER_PATH;
  if (override && existsSync(override)) return override;

  const systemCandidates: string[] =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/google-chrome",
            "/usr/bin/microsoft-edge",
          ];

  for (const c of systemCandidates) {
    if (existsSync(c)) return c;
  }
  return findPlaywrightCachedBrowser();
}

function startStaticServer(rootDir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const mimeTypes: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
  };
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      try {
        const reqPath = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
        if (reqPath === "/favicon.ico") {
          res.writeHead(204);
          res.end();
          return;
        }
        const safeRel = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, "");
        const filePath = path.join(rootDir, safeRel);
        if (!filePath.startsWith(path.resolve(rootDir))) {
          res.writeHead(403);
          res.end("Forbidden");
          return;
        }
        const data = await readFile(filePath);
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { "content-type": mimeTypes[ext] ?? "application/octet-stream" });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end("Not found");
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((r, j) => server.close((err) => (err ? j(err) : r()))),
      });
    });
  });
}

/**
 * Real rendered visual validation gate using headless Chromium (`playwright-core`).
 * Checks: console/page errors, horizontal overflow, WCAG 2.1 text contrast,
 * SVG text clipping + animateMotion circle cx/cy offset alignment, blank iframes,
 * and saves full-page screenshots at desktop (1280x800) and narrow (720x800) viewports.
 */
export async function runVisualValidation(params: {
  htmlFilePath: string;
  screenshotsDir: string;
  serveRoot?: string;
  browserPath?: string;
  desktopViewport?: { width: number; height: number };
  narrowViewport?: { width: number; height: number };
}): Promise<VisualValidationResult> {
  const started = Date.now();
  const browserPath = detectBrowserExecutable(params.browserPath);
  const desktopViewport = params.desktopViewport ?? { width: 1280, height: 800 };
  const narrowViewport = params.narrowViewport ?? { width: 720, height: 800 };
  if (!browserPath) {
    return {
      passed: false,
      engine: "playwright-core",
      browserPath: "missing",
      checks: [
        {
          name: "browser-available",
          passed: false,
          detail: "No Chrome/Edge/Chromium binary found (set LDCA_BROWSER_PATH or install Chromium).",
        },
      ],
      screenshots: [],
      durationMs: Date.now() - started,
    };
  }

  const absHtml = path.resolve(params.htmlFilePath);
  const serveRoot = path.resolve(params.serveRoot ?? path.dirname(absHtml));
  const relPath = path.relative(serveRoot, absHtml).replaceAll("\\", "/");
  await mkdir(params.screenshotsDir, { recursive: true });

  const server = await startStaticServer(serveRoot);
  const browser = await chromium.launch({
    executablePath: browserPath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const screenshots: string[] = [];

  try {
    const allowedOrigin = new URL(server.url).origin;
    const context = await browser.newContext({ viewport: desktopViewport });
    const page = await context.newPage();
    // Block all origins outside the ephemeral static server so agent HTML cannot probe localhost or exfiltrate (B12).
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (url.startsWith("data:") || url === "about:blank") {
        return route.continue();
      }
      try {
        if (new URL(url).origin === allowedOrigin) {
          return route.continue();
        }
      } catch {
        // invalid URL -> abort below
      }
      return route.abort();
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${server.url}/${relPath}`, { waitUntil: "networkidle", timeout: 20_000 });
    await page.waitForTimeout(600);

    const desktopShot = path.join(params.screenshotsDir, "visual-desktop.png");
    await page.screenshot({ path: desktopShot, fullPage: true });
    screenshots.push(path.basename(desktopShot));

    const audit = (await page.evaluate(`(() => {
      function parseRgba(str) {
        const m = str.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/);
        if (!m) return [255, 255, 255, 0];
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      }
      function blend(fg, bg) {
        const a = fg[3];
        return [
          Math.round(fg[0] * a + bg[0] * (1 - a)),
          Math.round(fg[1] * a + bg[1] * (1 - a)),
          Math.round(fg[2] * a + bg[2] * (1 - a)),
        ];
      }
      function effectiveBg(el) {
        const layers = [];
        let cur = el;
        while (cur) {
          const rgba = parseRgba(getComputedStyle(cur).backgroundColor);
          if (rgba[3] > 0) layers.push(rgba);
          if (rgba[3] === 1) break;
          cur = cur.parentElement;
        }
        let acc = [255, 255, 255];
        for (let i = layers.length - 1; i >= 0; i--) {
          acc = blend(layers[i], acc);
        }
        return acc;
      }
      function luminance(rgb) {
        const lin = rgb.map((c) => {
          const s = c / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      }
      function contrast(a, b) {
        const l1 = luminance(a);
        const l2 = luminance(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }

      const overflowPx = document.documentElement.scrollWidth - window.innerWidth;

      const lowContrast = [];
      const selector = "h1,h2,h3,h4,p,li,td,th,a,button,code,pre,span,strong,dt,dd";
      document.querySelectorAll(selector).forEach((el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        const text = Array.from(el.childNodes)
          .filter((n) => n.nodeType === Node.TEXT_NODE)
          .map((n) => (n.textContent || "").trim())
          .join(" ")
          .trim();
        if (!text) return;
        const cs = getComputedStyle(el);
        if (cs.visibility === "hidden" || Number(cs.opacity) === 0) return;
        const fg = parseRgba(cs.color);
        const bg = effectiveBg(el);
        const fgRgb = blend(fg, bg);
        const ratio = contrast(fgRgb, bg);
        const fontSize = parseFloat(cs.fontSize);
        const bold = Number(cs.fontWeight) >= 700 || cs.fontWeight === "bold";
        const minRatio = fontSize >= 24 || (bold && fontSize >= 18.66) ? 3.0 : 4.5;
        if (ratio < minRatio && lowContrast.length < 5) {
          lowContrast.push(el.tagName.toLowerCase() + ' "' + text.slice(0, 28) + '" ratio=' + ratio.toFixed(2) + ":1 (<" + minRatio + ")");
        }
      });

      const svgIssues = [];
      document.querySelectorAll("svg").forEach((svg, idx) => {
        const sr = svg.getBoundingClientRect();
        if (sr.width === 0 || sr.height === 0) return;
        svg.querySelectorAll("text").forEach((t) => {
          const tr = t.getBoundingClientRect();
          if (tr.width === 0 || tr.height === 0) return;
          if (tr.right > sr.right + 2 || tr.left < sr.left - 2) {
            svgIssues.push("svg#" + (svg.id || idx) + ' text "' + (t.textContent || "").trim().slice(0, 28) + '" clips horizontally');
          }
        });
        svg.querySelectorAll("circle").forEach((c) => {
          if (!c.querySelector("animateMotion")) return;
          const cx = parseFloat(c.getAttribute("cx") || "0");
          const cy = parseFloat(c.getAttribute("cy") || "0");
          if (Math.abs(cx) > 0.5 || Math.abs(cy) > 0.5) {
            svgIssues.push("svg#" + (svg.id || idx) + " animateMotion circle has non-zero cx=" + cx + ", cy=" + cy + " (offsets dot off wire)");
          }
        });
      });

      const blankIframes = [];
      document.querySelectorAll("iframe").forEach((f, i) => {
        try {
          const html = (f.contentDocument && f.contentDocument.body && f.contentDocument.body.innerHTML || "").trim();
          if (!html) blankIframes.push("iframe#" + (f.id || i) + " (" + (f.getAttribute("src") || "no-src") + ")");
        } catch {
          blankIframes.push("iframe#" + (f.id || i) + " blocked cross-origin/file access");
        }
      });

      return { overflowPx, lowContrast, svgIssues, blankIframes };
    })()`)) as {
      overflowPx: number;
      lowContrast: string[];
      svgIssues: string[];
      blankIframes: string[];
    };

    // Narrow viewport screenshot check
    await page.setViewportSize(narrowViewport);
    await page.waitForTimeout(300);
    const narrowShot = path.join(params.screenshotsDir, "visual-narrow.png");
    await page.screenshot({ path: narrowShot, fullPage: true });
    screenshots.push(path.basename(narrowShot));

    const checks = [
      {
        name: "no-console-or-page-errors",
        passed: consoleErrors.length === 0 && pageErrors.length === 0,
        detail:
          consoleErrors.length + pageErrors.length === 0
            ? "0 console errors, 0 page errors"
            : [...consoleErrors, ...pageErrors].slice(0, 3).join("; "),
      },
      {
        name: "no-horizontal-overflow",
        passed: audit.overflowPx <= 1,
        detail:
          audit.overflowPx <= 1
            ? `No desktop horizontal overflow (${desktopViewport.width}px)`
            : `Overflows horizontally by ${Math.round(audit.overflowPx)}px`,
      },
      {
        name: "wcag-text-contrast",
        passed: audit.lowContrast.length === 0,
        detail:
          audit.lowContrast.length === 0
            ? "All visible text meets WCAG 2.1 contrast (>=4.5:1 normal, >=3:1 large)"
            : audit.lowContrast.join("; "),
      },
      {
        name: "svg-text-and-motion-alignment",
        passed: audit.svgIssues.length === 0,
        detail:
          audit.svgIssues.length === 0
            ? "No clipped SVG labels or offset animateMotion circles"
            : audit.svgIssues.slice(0, 4).join("; "),
      },
      {
        name: "no-blank-iframes",
        passed: audit.blankIframes.length === 0,
        detail:
          audit.blankIframes.length === 0
            ? "No blank or blocked iframes"
            : audit.blankIframes.join("; "),
      },
    ];

    await context.close();
    return {
      passed: checks.every((c) => c.passed),
      engine: "playwright-core",
      browserPath,
      checks,
      screenshots,
      durationMs: Date.now() - started,
    };
  } finally {
    await browser.close();
    await server.close();
  }
}
