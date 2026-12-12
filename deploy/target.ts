/** The units also start independently of migrations, for example after a reboot. */
export function checkTarget(target: string | undefined, roles: string | undefined) {
  if (target !== "staging" && target !== "production") throw new Error("Expected production or staging");
  if (target === "staging" && roles?.trim()) throw new Error("Keep DISCORD_ROLE_IDS unset on staging");
}

if (import.meta.main) checkTarget(process.env.DEPLOY_TARGET, process.env.DISCORD_ROLE_IDS);
