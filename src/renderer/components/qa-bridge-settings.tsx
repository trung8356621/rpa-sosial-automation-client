import { useEffect, useState } from "react";
import type { ClientQaBridgeStatus } from "../../shared/contracts.js";

export function QaBridgeSettings() {
  const [status, setStatus] = useState<ClientQaBridgeStatus>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (pending) return;
    let active = true;
    const refresh = async () => {
      try {
        const status = await window.client.invoke({ type: "getQaBridgeStatus" }) as ClientQaBridgeStatus;
        if (active) setStatus(status);
      } catch {
        if (active) setStatus(undefined);
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [pending]);

  async function toggle(enabled: boolean) {
    setPending(true);
    setError("");
    try {
      setStatus(await window.client.invoke({ type: "setQaBridgeEnabled", enabled }) as ClientQaBridgeStatus);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(false);
    }
  }

  const disabled = !status || pending || status.locked;
  const label = !status ? "Đang đọc trạng thái" : status.state === "listening" ?
    `Sẵn sàng kết nối qua 127.0.0.1:${status.port}` :
    status.state === "expired" ? "Đã hết hạn" : "Đang tắt";

  return <section className="card" aria-label="AI Agent Integration">
    <h2>AI Agent Integration</h2>
    <p role="status">{status?.instanceId && `${status.instanceId} · `}{label}</p>
    {status?.state === "listening" && status.expiresAt !== null &&
      <p>Hết hạn lúc {new Date(status.expiresAt).toLocaleTimeString()}</p>}
    <p>Dành cho AI Agent và fixture loopback.</p>
    {status?.locked && <p>Chờ Campaign hoặc automation kết thúc trước khi đổi QA Bridge.</p>}
    {status?.state !== "listening" &&
      <button disabled={disabled} onClick={() => void toggle(true)}>Bật QA Bridge</button>}
    {status && status.state !== "off" &&
      <button disabled={disabled} onClick={() => void toggle(false)}>Tắt QA Bridge</button>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
