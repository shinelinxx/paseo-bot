import { execCommand } from "@getpaseo/plugin/server";

export async function sendDesktopNotification(opts: {
  enabled: boolean;
  title: string;
  subtitle?: string;
  body: string;
}): Promise<void> {
  if (!opts.enabled || process.platform !== "darwin") return;
  const cleanBody = opts.body.replace(/\s+/g, " ").trim().slice(0, 220);
  const cleanTitle = opts.title.trim().slice(0, 80);
  const cleanSubtitle = opts.subtitle?.trim().slice(0, 80);
  const jxa = [
    "const app = Application.currentApplication();",
    "app.includeStandardAdditions = true;",
    `app.displayNotification(${JSON.stringify(cleanBody)}, {`,
    `  withTitle: ${JSON.stringify(cleanTitle)},`,
    ...(cleanSubtitle ? [`  subtitle: ${JSON.stringify(cleanSubtitle)},`] : []),
    "});",
  ].join("\n");

  try {
    await execCommand("osascript", ["-l", "JavaScript", "-e", jxa], {
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    });
  } catch (err) {
    console.error("[paseo-bot] desktop notification failed:", err);
  }
}
