const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function createError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

async function supabaseRequest(baseUrl, path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, options);
  const payload = await readJson(response);
  if (!response.ok) {
    const message = payload && (payload.msg || payload.message || payload.error_description || payload.error);
    throw createError(message || `Supabase request failed (${response.status})`, response.status);
  }
  return payload;
}

function serviceHeaders(serviceRoleKey, extra = {}) {
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    ...extra
  };
}

async function listAuthUsers(baseUrl, serviceRoleKey) {
  const users = [];
  for (let page = 1; page <= 100; page += 1) {
    const result = await supabaseRequest(
      baseUrl,
      `/auth/v1/admin/users?page=${page}&per_page=100`,
      { headers: serviceHeaders(serviceRoleKey) }
    );
    const batch = result && Array.isArray(result.users) ? result.users : [];
    users.push(...batch);
    if (batch.length < 100) return users;
  }
  throw new Error('Staff listing exceeded the supported account limit');
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { error: 'Use POST for staff-management actions.' });
  }

  const baseUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!baseUrl || !anonKey || !serviceRoleKey) {
    return sendJson(res, 500, { error: 'Staff management is not configured on the server.' });
  }

  try {
    const authorization = req.headers.authorization || '';
    const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
    if (!tokenMatch) throw createError('Sign in as an administrator to manage staff.', 401);

    let caller;
    try {
      caller = await supabaseRequest(baseUrl, '/auth/v1/user', {
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${tokenMatch[1]}`
        }
      });
    } catch (error) {
      if (error.status === 401) throw createError('Your sign-in session is invalid. Sign in again.', 401);
      throw error;
    }

    const callerRoles = await supabaseRequest(
      baseUrl,
      `/rest/v1/dagari_members?user_id=eq.${encodeURIComponent(caller.id)}&select=role`,
      { headers: serviceHeaders(serviceRoleKey) }
    );
    if (!Array.isArray(callerRoles) || !callerRoles.some((member) => member.role === 'admin')) {
      throw createError('Only a Dagari administrator can manage staff.', 403);
    }

    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        throw createError('Request body must be valid JSON.', 400);
      }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw createError('Request body must be a JSON object.', 400);
    }

    if (body.action === 'list') {
      const members = await supabaseRequest(
        baseUrl,
        '/rest/v1/dagari_members?role=eq.staff&select=user_id',
        { headers: serviceHeaders(serviceRoleKey) }
      );
      if (!Array.isArray(members)) throw new Error('Supabase returned an invalid staff list');
      if (!members.length) return sendJson(res, 200, { staff: [] });

      const users = await listAuthUsers(baseUrl, serviceRoleKey);
      const usersById = new Map(users.map((user) => [user.id, user]));
      const staff = members.map(({ user_id: id }) => ({
        id,
        email: usersById.get(id)?.email || ''
      }));
      return sendJson(res, 200, { staff });
    }

    if (body.action === 'invite') {
      if (typeof body.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim())) {
        throw createError('Enter a valid staff email address.', 400);
      }
      const email = body.email.trim().toLowerCase();
      const redirectTo = process.env.SUPABASE_REDIRECT_URL;
      const invitePath = redirectTo
        ? `/auth/v1/invite?redirect_to=${encodeURIComponent(redirectTo)}`
        : '/auth/v1/invite';
      let invitedUser;
      let accountAlreadyExisted = false;
      try {
        const invited = await supabaseRequest(baseUrl, invitePath, {
          method: 'POST',
          headers: serviceHeaders(serviceRoleKey),
          body: JSON.stringify({ email })
        });
        invitedUser = invited && (invited.user || invited);
      } catch (error) {
        if (!/already (?:been )?registered/i.test(error.message || '')) throw error;
        const users = await listAuthUsers(baseUrl, serviceRoleKey);
        invitedUser = users.find((user) => user.email && user.email.toLowerCase() === email);
        if (!invitedUser) throw error;
        accountAlreadyExisted = true;
      }
      if (!invitedUser || !UUID_PATTERN.test(invitedUser.id || '')) {
        throw new Error('Supabase did not return a valid user account');
      }

      if (accountAlreadyExisted) {
        const memberships = await supabaseRequest(
          baseUrl,
          `/rest/v1/dagari_members?user_id=eq.${encodeURIComponent(invitedUser.id)}&select=role`,
          { headers: serviceHeaders(serviceRoleKey) }
        );
        if (!Array.isArray(memberships)) throw new Error('Supabase returned an invalid membership result');
        if (memberships.some((member) => member.role === 'admin')) {
          throw createError('That account already has Dagari administrator access.', 409);
        }
        if (memberships.some((member) => member.role === 'staff')) {
          return sendJson(res, 200, {
            email,
            message: 'This account already has Dagari staff access.'
          });
        }
      }

      try {
        await supabaseRequest(
          baseUrl,
          '/rest/v1/dagari_members?on_conflict=user_id',
          {
            method: 'POST',
            headers: serviceHeaders(serviceRoleKey, {
              Prefer: 'resolution=merge-duplicates,return=minimal'
            }),
            body: JSON.stringify({ user_id: invitedUser.id, role: 'staff' })
          }
        );
      } catch (error) {
        if (!accountAlreadyExisted) {
          try {
            await supabaseRequest(
              baseUrl,
              `/auth/v1/admin/users/${encodeURIComponent(invitedUser.id)}`,
              { method: 'DELETE', headers: serviceHeaders(serviceRoleKey) }
            );
          } catch (cleanupError) {
            console.error('Could not remove invited user after staff-role assignment failed', cleanupError);
          }
        }
        const source = accountAlreadyExisted ? 'The existing account was found' : 'The invitation was created';
        throw new Error(`${source}, but the staff role could not be assigned: ${error.message}`);
      }

      const message = accountAlreadyExisted
        ? 'This email already has an account. Dagari staff access has been added; the user can sign in with their existing account.'
        : 'Staff invitation sent.';
      return sendJson(res, accountAlreadyExisted ? 200 : 201, { email, message });
    }

    if (body.action === 'remove') {
      if (typeof body.userId !== 'string' || !UUID_PATTERN.test(body.userId)) {
        throw createError('Select a valid staff account.', 400);
      }
      const removed = await supabaseRequest(
        baseUrl,
        `/rest/v1/dagari_members?user_id=eq.${encodeURIComponent(body.userId)}&role=eq.staff`,
        {
          method: 'DELETE',
          headers: serviceHeaders(serviceRoleKey, { Prefer: 'return=representation' })
        }
      );
      if (!Array.isArray(removed) || !removed.length) {
        throw createError('That staff account was not found or no longer has staff access.', 404);
      }
      return sendJson(res, 200, { message: 'Dagari staff access revoked.' });
    }

    throw createError('Unsupported staff-management action.', 400);
  } catch (error) {
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500
      ? error.status
      : 500;
    if (status === 500) console.error('Dagari staff-management request failed', error);
    return sendJson(res, status, {
      error: status === 500 ? 'Staff-management request failed. Check the server logs.' : error.message
    });
  }
};
