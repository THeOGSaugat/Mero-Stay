"use client";

import { useEffect, useState } from "react";
import { apiRequest, describeApiError } from "@/lib/api-client";
import { useAuth } from "../auth/auth-provider";
import { Alert, buttonSecondary } from "../ui/primitives";

/**
 * DEV ONLY: "Simulate successful payment" (real gateways cannot return to localhost). Shown only
 * in a development build (never in `next build` output, where NODE_ENV is production) AND only
 * when the API says its simulator exists: GET /dev/payments/simulator answers 404 unless the API
 * runs outside production with PAYMENT_SIMULATOR_ENABLED=true. The API decides what is paid.
 */
export function DevPaymentSimulator({ tripId }: { tripId: string }) {
  if (process.env.NODE_ENV === "production") return null;
  return <SimulatorButton tripId={tripId} />;
}

function SimulatorButton({ tripId }: { tripId: string }) {
  const { state } = useAuth();
  const csrfToken = state.status === "authenticated" ? state.csrfToken : null;
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    apiRequest<{ data: { enabled: boolean } }>("/dev/payments/simulator").then(
      (body) => {
        if (active) setAvailable(body.data.enabled === true);
      },
      () => undefined, // 404: the simulator is off; show nothing.
    );
    return () => {
      active = false;
    };
  }, []);

  if (!available) return null;

  async function simulate() {
    setBusy(true);
    setError(null);
    try {
      await apiRequest("/dev/payments/simulate-success", {
        method: "POST",
        body: { tripId },
        csrfToken,
      });
      window.location.reload();
    } catch (err) {
      setError(describeApiError(err));
      setBusy(false);
    }
  }

  return (
    <div className="mt-4 rounded-card border-2 border-dashed border-line bg-surface p-4">
      <p className="text-sm text-muted">
        Development only: no gateway is called and no money moves.
      </p>
      {error ? (
        <div className="mt-2">
          <Alert>{error}</Alert>
        </div>
      ) : null}
      <button
        type="button"
        data-testid="dev-simulate-payment"
        className={`${buttonSecondary} mt-2 min-h-11`}
        onClick={() => void simulate()}
        disabled={busy || !csrfToken}
      >
        {busy ? "Simulating…" : "🧪 Simulate successful payment (dev only)"}
      </button>
    </div>
  );
}
