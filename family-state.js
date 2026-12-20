export function familyFor(state, scope) {
  return state.relationships?.[scope] ?? { children: {}, siblings: {} };
}

export function hasChild(state, scope, parent, child) {
  return (familyFor(state, scope).children[parent] ?? []).includes(child);
}

export function hasSibling(state, scope, first, second) {
  return (familyFor(state, scope).siblings[first] ?? []).includes(second);
}

export function marriageFor(state, user) {
  return state.marriages?.[user] ?? null;
}

export function canAnswerMarriage(request, { userId, channelId, scope, botDM }) {
  return request.recipient === userId && request.channel === channelId &&
    (request.crossDM ? botDM : request.scope === scope);
}

export function changeMarriage(state, first, second, type, at, add) {
  const next = structuredClone(state);
  next.marriages ??= {};
  if (add) {
    if (first === second || next.marriages[first] || next.marriages[second] ||
        !['couple', 'platonic'].includes(type)) throw new Error('Marriage is unavailable.');
    next.marriages[first] = { partner: second, type, at };
    next.marriages[second] = { partner: first, type, at };
  } else {
    if (next.marriages[first]?.partner !== second || next.marriages[second]?.partner !== first) {
      throw new Error('Marriage has changed.');
    }
    delete next.marriages[first];
    delete next.marriages[second];
  }
  return next;
}

export function changeFamily(state, scope, kind, first, second, add) {
  const next = structuredClone(state);
  next.relationships ??= {};
  const family = next.relationships[scope] ??= { children: {}, siblings: {} };
  const update = (table, owner, member) => {
    const old = table[owner] ?? [];
    table[owner] = add ? [...new Set([...old, member])] : old.filter(id => id !== member);
    if (!table[owner].length) delete table[owner];
  };
  if (kind === 'child') update(family.children, first, second);
  else if (kind === 'sibling') {
    update(family.siblings, first, second);
    update(family.siblings, second, first);
  } else throw new Error('Unknown family relationship: ' + kind);
  return next;
}
