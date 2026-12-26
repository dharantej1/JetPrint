import { useEffect, useId, useState } from "react";
import { Clock3, Eye, EyeOff, KeyRound, ShieldCheck } from "lucide-react";
import { testRazorpayKeys } from "../api/tauri";
import type { KioskState } from "../types";

export function usePaymentSettings(state: KioskState) {
  const [id, setId] = useState(state.razorpayKeyId ?? "");
  const [secret, setSecret] = useState("");
  const [minutes, setMinutes] = useState(String(state.sessionTimeoutMinutes ?? 60));

  return {
    id, setId, secret, setSecret, minutes, setMinutes,
    saved: state.hasRazorpaySecret && id.trim() === state.razorpayKeyId,
    settings: {
      razorpayKeyId: id.trim(),
      razorpayKeySecret: secret.trim() || undefined,
      sessionTimeoutMinutes: Number(minutes),
    },
  };
}

function CredentialField({ label, value, placeholder, disabled, onChange }: {
  label: string;
  value: string;
  placeholder: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const inputId = useId();
  const [visible, setVisible] = useState(false);
  const action = `${visible ? "Hide" : "Show"} ${label}`;

  useEffect(() => {
    if (disabled || !value) setVisible(false);
  }, [disabled, value]);

  return (
    <div className="form-group">
      <label htmlFor={inputId} className="form-label">{label}</label>
      <div style={{ display: "flex", gap: 8 }}>
        <input
          id={inputId}
          type={visible ? "text" : "password"}
          autoComplete="new-password"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          style={{ flex: 1, minWidth: 0 }}
          onChange={e => onChange(e.target.value)}
        />
        <button
          className="btn-secondary"
          type="button"
          aria-label={action}
          title={action}
          disabled={disabled || !value}
          style={{ padding: 10, opacity: value ? 1 : 0.45 }}
          onClick={() => setVisible(previous => !previous)}
        >
          {visible ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
      </div>
    </div>
  );
}

export function PaymentSettings({ form, saving = false, layout = "stack" }: {
  form: ReturnType<typeof usePaymentSettings>;
  saving?: boolean;
  layout?: "stack" | "columns";
}) {
  const expanded = layout === "columns";
  const durationId = useId();
  const keyType = form.id.trim().startsWith("rzp_test_") ? "Test keys"
    : form.id.trim().startsWith("rzp_live_") ? "Live keys" : null;
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState("");

  async function test() {
    setTesting(true);
    setMessage("");
    try {
      await testRazorpayKeys(form.id.trim(), form.secret.trim());
      setMessage("Razorpay accepted the keys. No charge was made.");
    } catch (e) {
      setMessage(typeof e === "string" ? e : "Could not test the keys.");
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className={expanded ? "payment-settings payment-columns" : "payment-settings"}>
      <section className="payment-panel">
        <h3>
          {expanded && <KeyRound size={19} />}
          Razorpay API keys
          {expanded && keyType && <span className="payment-key-type">{keyType}</span>}
        </h3>
        <p>Keys stay on this kiosk. Relay Dev Mode skips Razorpay checkout.</p>
        <CredentialField
          label="Key ID"
          placeholder="Enter key ID"
          value={form.id}
          disabled={testing || saving}
          onChange={value => { form.setId(value); setMessage(""); }}
        />
        <CredentialField
          label="Key secret"
          placeholder={form.saved ? "Leave blank to keep the saved secret" : "Enter key secret"}
          value={form.secret}
          disabled={testing || saving}
          onChange={value => { form.setSecret(value); setMessage(""); }}
        />
        <div className="payment-test-row">
          <button className="btn-secondary" type="button" onClick={test}
            disabled={saving || testing || !form.id.trim() || (!form.saved && !form.secret.trim())}>
            {expanded && <ShieldCheck size={17} />}
            {testing ? "Testing…" : "Test Keys"}
          </button>
          <p role="status">{message || (expanded && "No charge is made when testing keys.")}</p>
        </div>
      </section>
      <section className="payment-panel">
        <h3>{expanded && <Clock3 size={19} />}Print session</h3>
        <p>Time to start printing after payment is confirmed.</p>
        <div className="form-group">
          <label className="form-label" htmlFor={durationId}>Duration (minutes)</label>
          <div className="payment-duration">
            <input id={durationId} type="number" min={1} max={1440} step={1} required
              value={form.minutes} disabled={saving} onChange={e => form.setMinutes(e.target.value)} />
            {expanded && (
              <div className="payment-presets" role="group" aria-label="Session presets">
                {[15, 30, 60, 120].map(minutes => (
                  <button key={minutes} type="button" className="btn-secondary" disabled={saving}
                    aria-pressed={Number(form.minutes) === minutes}
                    onClick={() => form.setMinutes(String(minutes))}>
                    {minutes} min
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="payment-expiry">
          {expanded && <strong>When the session ends</strong>}
          <p>If printing hasn’t started, the OTP expires and the kiosk requests a full refund.
            Prints already underway continue.</p>
          <p>Changes apply to new payments only.</p>
        </div>
      </section>
    </div>
  );
}
