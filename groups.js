const crypto = require('crypto');
const getPool = () => require('./db').pool;

const MAX_GROUPS_CREATED = 10;
const MAX_ACCOUNTS_CREATED = 10;

const newToken = () => crypto.randomBytes(24).toString('hex');
const cleanName = (s, max = 40) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

async function withTx(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function userGroups(userId) {
  const { rows } = await getPool().query(
    `SELECT g.id, g.name, g.creator_id,
            (SELECT count(*)::int FROM group_members m2 WHERE m2.group_id = g.id) AS member_count
     FROM friend_groups g
     JOIN group_members m ON m.group_id = g.id
     WHERE m.user_id = $1
     ORDER BY g.id`,
    [userId]
  );
  return rows;
}

async function createGroup(userId, name) {
  const clean = cleanName(name) || 'My group';
  return withTx(async (db) => {
    const c = await db.query('SELECT count(*)::int AS n FROM friend_groups WHERE creator_id = $1', [userId]);
    if (c.rows[0].n >= MAX_GROUPS_CREATED) return null;
    const g = await db.query(
      'INSERT INTO friend_groups (name, creator_id, invite_token) VALUES ($1, $2, $3) RETURNING id',
      [clean, userId, newToken()]
    );
    await db.query('INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)', [g.rows[0].id, userId]);
    return g.rows[0].id;
  });
}

// Returns the group only if this user is a member of it
async function getGroupFor(userId, groupId) {
  const { rows } = await getPool().query(
    `SELECT g.id, g.name, g.creator_id, g.invite_token
     FROM friend_groups g
     JOIN group_members m ON m.group_id = g.id
     WHERE g.id = $1 AND m.user_id = $2`,
    [groupId, userId]
  );
  return rows[0] || null;
}

async function groupMembers(groupId) {
  const { rows } = await getPool().query(
    `SELECT u.id, u.display_name,
            EXISTS (SELECT 1 FROM connections c WHERE c.user_id = u.id) AS has_device
     FROM group_members m
     JOIN users u ON u.id = m.user_id
     WHERE m.group_id = $1
     ORDER BY m.joined_at, u.id`,
    [groupId]
  );
  return rows;
}

async function memberIds(groupId) {
  const { rows } = await getPool().query('SELECT user_id FROM group_members WHERE group_id = $1', [groupId]);
  return rows.map((r) => r.user_id);
}

// Everything a page needs to know about the viewer's groups.
// Users with no group get one automatically.
async function groupContext(userId, cookieGid) {
  const exists = await getPool().query('SELECT 1 FROM users WHERE id = $1', [userId]);
  if (!exists.rows.length) return null;

  let groups = await userGroups(userId);
  if (!groups.length) {
    await createGroup(userId, 'My group');
    groups = await userGroups(userId);
  }
  const want = parseInt(cookieGid, 10);
  const current = groups.find((g) => g.id === want) || groups[0];
  return { groups, current, ids: await memberIds(current.id) };
}

// Creator adds a brand-new person: makes their account and puts them in the group
async function addNewPerson(creatorId, groupId, name) {
  const clean = cleanName(name, 50);
  if (!clean) return { error: 'Enter a name.' };
  return withTx(async (db) => {
    const g = await db.query('SELECT creator_id FROM friend_groups WHERE id = $1', [groupId]);
    if (!g.rows.length || g.rows[0].creator_id !== creatorId) {
      return { error: 'Only the group creator can add people.' };
    }
    const c = await db.query('SELECT count(*)::int AS n FROM users WHERE created_by = $1', [creatorId]);
    if (c.rows[0].n >= MAX_ACCOUNTS_CREATED) return { error: 'Account limit reached.' };

    const token = newToken();
    const u = await db.query(
      'INSERT INTO users (display_name, invite_token, created_by) VALUES ($1, $2, $3) RETURNING id',
      [clean, token, creatorId]
    );
    await db.query('INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)', [groupId, u.rows[0].id]);
    return { token, name: clean };
  });
}

// An existing account joins through the group's link
async function joinByToken(userId, token) {
  const pool = getPool();
  const { rows } = await pool.query('SELECT id, name FROM friend_groups WHERE invite_token = $1', [token]);
  if (!rows.length) return null;
  await pool.query(
    'INSERT INTO group_members (group_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [rows[0].id, userId]
  );
  return rows[0];
}

async function rotateInvite(userId, groupId) {
  await getPool().query(
    'UPDATE friend_groups SET invite_token = $1 WHERE id = $2 AND creator_id = $3',
    [newToken(), groupId, userId]
  );
}

async function removeMember(creatorId, groupId, memberId) {
  if (!Number.isInteger(memberId)) return;
  await getPool().query(
    `DELETE FROM group_members m USING friend_groups g
     WHERE g.id = m.group_id AND g.id = $1 AND g.creator_id = $2
       AND m.user_id = $3 AND m.user_id <> g.creator_id`,
    [groupId, creatorId, memberId]
  );
}

async function leaveGroup(userId, groupId) {
  await getPool().query(
    `DELETE FROM group_members m USING friend_groups g
     WHERE g.id = m.group_id AND g.id = $1 AND m.user_id = $2 AND g.creator_id <> $2`,
    [groupId, userId]
  );
}

async function deleteGroup(userId, groupId) {
  await getPool().query('DELETE FROM friend_groups WHERE id = $1 AND creator_id = $2', [groupId, userId]);
}

module.exports = {
  userGroups, createGroup, getGroupFor, groupMembers, memberIds, groupContext,
  addNewPerson, joinByToken, rotateInvite, removeMember, leaveGroup, deleteGroup,
};