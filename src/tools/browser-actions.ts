// Only observations can run without interaction approval. Unknown actions fail closed.
const observations = ['open', 'snapshot', 'console', 'network', 'scroll', 'back', 'forward', 'reload'];
export const browserActions = [...observations, 'click', 'fill', 'submit', 'screenshot'];

export function isBrowserObservation(action: unknown): boolean {
  return typeof action === 'string' && observations.includes(action);
}

export function isBrowserMutation(action: unknown): boolean {
  return action === 'click' || action === 'fill' || action === 'submit';
}
