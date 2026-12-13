import type { HandlerContext, HandlerResult } from "@nexus/identity-and-access";

type Args = Record<string, unknown>;

type ValidatedArgs = {
  organizationId: string;
  policyType: string;
};

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed: string = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validateArgs(args: Args): ValidatedArgs {
  const organizationId: string | null = asNonEmptyString(args.organizationId);
  const policyType: string | null = asNonEmptyString(args.policyType);

  if (!organizationId || !policyType) {
    throw new Error("invalid_arguments: organizationId and policyType are required");
  }

  return {
    organizationId,
    policyType,
  };
}

export async function handleDraftPolicyFromSnapshot(
  ctx: HandlerContext,
  args: Args,
): Promise<HandlerResult> {
  try {
    const parsed: ValidatedArgs = validateArgs(args);

    return {
      ok: true,
      data: {
        status: "confirm_required",
        tool: "draft_policy_from_snapshot",
        autonomy: "confirm",
        message:
          "This tool performs a mutation (writes a draft policy version). Route through cross-boundary confirm bridge before execution.",
        request: {
          organizationId: parsed.organizationId,
          policyType: parsed.policyType,
        },
        actor: {
          userId: (ctx as { userId?: string }).userId ?? null,
        },
      },
    };
  } catch (error: unknown) {
    const message: string =
      error instanceof Error ? error.message : "failed_to_prepare_draft_policy_request";

    return {
      ok: false,
      error: {
        code: "invalid_arguments",
        message,
      },
    };
  }
}
