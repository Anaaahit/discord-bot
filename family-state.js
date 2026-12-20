export function familyFor(state, scope) {
  return state.relationships?.[scope] ?? { children: {}, siblings: {} };
}

export function hasChild(state, scope, parent, child) {
  return (familyFor(state, scope).children[parent] ?? []).includes(child);
}

export function hasSibling(state, scope, first, second) {
  return (familyFor(state, scope).siblings[first] ?? []).includes(second);
}

export function marriagesFor(state, user) {
  const saved = state.marriages?.[user];
  // Older saves store a single spouse object. Read those as a one-item list.
  return Array.isArray(saved) ? saved : saved ? [saved] : [];
}

export function marriageFor(state, user, partner) {
  return marriagesFor(state, user).find(entry => entry.partner === partner) ?? null;
}

export function canAnswerMarriage(request, { userId, channelId, scope, botDM }) {
  return request.recipient === userId && request.channel === channelId &&
    (request.crossDM ? botDM : request.scope === scope);
}

export function changeMarriage(state, first, second, type, at, add) {
  const next = structuredClone(state);
  next.marriages ??= {};
  if (add) {
    if (first === second || marriageFor(next, first, second) || marriageFor(next, second, first) ||
        !['couple', 'platonic'].includes(type)) throw new Error('Marriage is unavailable.');
    next.marriages[first] = [...marriagesFor(next, first), { partner: second, type, at }];
    next.marriages[second] = [...marriagesFor(next, second), { partner: first, type, at }];
  } else {
    if (marriageFor(next, first, second)?.at !== at || marriageFor(next, second, first)?.at !== at ||
        marriageFor(next, first, second)?.type !== type || marriageFor(next, second, first)?.type !== type) {
      throw new Error('Marriage has changed.');
    }
    for (const [user, partner] of [[first, second], [second, first]]) {
      const remaining = marriagesFor(next, user).filter(entry => entry.partner !== partner);
      if (remaining.length) next.marriages[user] = remaining;
      else delete next.marriages[user];
    }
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
