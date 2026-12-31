/** Send one notification to each token via Expo's push service. Returns tokens that are dead. */
export async function sendPush(tokens: string[], body: string): Promise<string[]> {
  const res = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      tokens.map((to) => ({
        to,
        title: 'Sunny',
        body: body.length > 240 ? `${body.slice(0, 239)}…` : body,
        sound: 'default',
      })),
    ),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Expo push HTTP ${res.status}`);
  const { data } = (await res.json()) as {
    data?: { status: string; message?: string; details?: { error?: string } }[];
  };
  const failed = (data ?? []).filter((t) => t.status !== 'ok');
  const dead = tokens.filter((_, i) => data?.[i]?.details?.error === 'DeviceNotRegistered');
  if (failed.length > dead.length)
    throw new Error(`Expo push rejected: ${failed.map((f) => f.message).join('; ')}`);
  return dead;
}
