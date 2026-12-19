export function homeRouterSwarmOptions(options, homeRouter) {
  if (!homeRouter) return options;
  return {
    ...options,
    maxPeers: Math.min(options.maxPeers ?? 64, 32),
    maxParallel: Math.min(options.maxParallel ?? 3, 3),
    randomPunchInterval: Infinity,
    deferRandomPunch: true,
  };
}
