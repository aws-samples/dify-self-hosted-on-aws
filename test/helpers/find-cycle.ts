type Resources = { [logicalId: string]: any };

// Cycle detection over Resources (DependsOn, Ref, Fn::GetAtt, Fn::Sub ${LogicalId}).
const collectRefs = (o: any, acc: Set<string>): void => {
  if (Array.isArray(o)) {
    for (const v of o) collectRefs(v, acc);
    return;
  }
  if (o == null || typeof o !== 'object') return;
  if (typeof o.Ref === 'string') acc.add(o.Ref);
  if ('Fn::GetAtt' in o) {
    const g = o['Fn::GetAtt'];
    if (Array.isArray(g) && typeof g[0] === 'string') acc.add(g[0]);
    if (typeof g === 'string') acc.add(g.split('.')[0]);
  }
  if ('Fn::Sub' in o) {
    const s = o['Fn::Sub'];
    const body = typeof s === 'string' ? s : Array.isArray(s) && typeof s[0] === 'string' ? s[0] : '';
    for (const m of body.matchAll(/\$\{([A-Za-z0-9]+)[.}]/g)) acc.add(m[1]);
  }
  for (const v of Object.values(o)) collectRefs(v, acc);
};

/** Returns one cycle as a list of logical IDs (first == last), or undefined if the graph is acyclic. */
export const findCycle = (resources: Resources): string[] | undefined => {
  const ids = new Set(Object.keys(resources));
  const graph = new Map<string, string[]>();
  for (const [id, r] of Object.entries<any>(resources)) {
    const acc = new Set<string>();
    collectRefs(r.Properties ?? {}, acc);
    const deps = r.DependsOn == null ? [] : Array.isArray(r.DependsOn) ? r.DependsOn : [r.DependsOn];
    for (const d of deps) acc.add(d);
    graph.set(
      id,
      [...acc].filter((x) => ids.has(x) && x !== id),
    );
  }

  // iterative DFS (the template has hundreds of resources)
  const state = new Map<string, 1 | 2>(); // 1 = on stack, 2 = done
  for (const start of graph.keys()) {
    if (state.has(start)) continue;
    const path: string[] = [];
    const iters: Iterator<string>[] = [];
    state.set(start, 1);
    path.push(start);
    iters.push(graph.get(start)![Symbol.iterator]());
    while (iters.length > 0) {
      const next = iters[iters.length - 1].next();
      if (next.done) {
        state.set(path.pop()!, 2);
        iters.pop();
        continue;
      }
      const m = next.value;
      const s = state.get(m);
      if (s === 1) return [...path.slice(path.indexOf(m)), m];
      if (s === 2) continue;
      state.set(m, 1);
      path.push(m);
      iters.push(graph.get(m)![Symbol.iterator]());
    }
  }
  return undefined;
};
