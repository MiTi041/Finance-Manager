import { getApiBaseUrl } from "@/lib/api";

export class RateLimitError extends Error {
  retryAfter: number;

  constructor(retryAfter: number, code?: string) {
    super(
      code === "SYNC_ALL_LIMITED"
        ? `Komplett-Sync bereits durchgeführt. Bitte warte ${retryAfter} Sekunden.`
        : `Bitte warte ${retryAfter} Sekunden vor der nächsten Anfrage.`,
    );
    this.name = "RateLimitError";
    this.retryAfter = retryAfter;
  }
}

export class LoginFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoginFailedError";
  }
}

export class TanRequiredError extends Error {
  constructor(public readonly challenge: string | null) {
    super(challenge || "Bitte generiere eine TAN und gib sie hier ein.");
    this.name = "TanRequiredError";
  }
}

export class TanCancelledError extends Error {}

type SyncBankContext = {
  scope?: string;
  bankName?: string;
};

export async function importFromFintsServer(
  onProgress: (percent: number) => void,
  days = 730,
  onTanRequiredChange?: (visible: boolean) => void,
  context?: SyncBankContext,
  requestTan?: (challenge: string | null, bankName: string) => Promise<string>,
) {
  const baseUrl = getApiBaseUrl();
  let tanHintVisible = false;
  const tanHintTimer = window.setTimeout(() => {
    tanHintVisible = true;
    onTanRequiredChange?.(true);
  }, 3500);

  try {
    let tan: string | undefined;
    while (true) {
      const response = await fetch(`${baseUrl}/transactions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ days, scope: context?.scope, tan }),
      });
      const payload = await response.json().catch(() => ({}));

      if (response.ok) break;
      const code = payload?.detail?.code ?? payload?.code;
      if (code === "RATE_LIMITED") {
        const retryAfter = payload?.detail?.retry_after ?? payload?.retry_after ?? 30;
        throw new RateLimitError(retryAfter, code);
      }
      const message =
        payload?.detail?.message ??
        payload?.detail ??
        code ??
        "FinTS request failed";
      if (code === "FINTS_LOGIN_FAILED") {
        throw new LoginFailedError(String(message));
      }
      if (code === "TAN_REQUIRED") {
        if (!requestTan) throw new TanRequiredError(payload?.detail?.challenge ?? null);
        tanHintVisible = true;
        onTanRequiredChange?.(true);
        tan = await requestTan(payload?.detail?.challenge ?? null, context?.bankName ?? "deiner Bank");
        if (!tan.trim()) throw new TanCancelledError();
        continue;
      }
      throw new Error(message);
    }

    onProgress(100);
  } finally {
    window.clearTimeout(tanHintTimer);
    onTanRequiredChange?.(false);
  }
}
