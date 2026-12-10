// Workspace deployments have a single registered owner per tenant.
export function trainingScope(env: NodeJS.ProcessEnv): string {
  const mode = env.TRAINING_MODE ?? "shared";
  if (mode === "shared") return "shared";
  const tenant = env.TRAINING_PERSONAL_TENANT_ID ?? "";
  if (mode !== "personal" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(tenant))
    throw Error("Set TRAINING_MODE to shared or configure an exclusive personal tenant.");
  return "personal:" + tenant.toLowerCase();
}
