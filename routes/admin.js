const express = require('express');
const crypto = require('crypto');
const { db } = require('../db');
const {
  getAllInstances,
  getRemoteInventory,
  getRemotes,
  addRemoteViaSsh,
  removeRemote,
  testRemote
} = require('../incus');
const { logAuditEvent, listAuditEvents, listAuditEventsForExport, getAdminActor } = require('../audit');
const {
  listOperationDefinitionsForRole,
  listAllOperationDefinitions,
  setOperationEnabled,
  setOperationRole,
  getMobileActionsStatus,
  setMobileActionsServerEnabled,
  dryRunOperationRequest
} = require('../operations');

const router = express.Router();

function csvEscape(value) {
  if (value == null) {
    return '';
  }

  const text = String(value);
  if (/[",\n\r]/.test(text)) {
    return '"' + text.replace(/"/g, '""') + '"';
  }

  return text;
}

function humanAuditActivity(row) {
  const eventType = row.event_type || 'unknown';
  const target = row.target_id || row.target_type || '';

  const labels = {
    'client.approved': 'Approved mobile client',
    'client.revoked': 'Revoked mobile client',
    'client.restored_pending': 'Restored mobile client to pending',
    'client.renamed': 'Renamed mobile client',
    'client.role.changed': 'Changed mobile client role',
    'instance.start': 'Started instance',
    'instance.stop': 'Stopped instance',
    'instance.restart': 'Restarted instance',
    'terminal.opened': 'Opened shell terminal',
    'terminal.closed': 'Closed shell terminal',
    'remote.added': 'Added remote',
    'remote.deleted': 'Deleted remote',
    'remote.tested': 'Tested remote',
    'operation.enabled': 'Enabled mobile operation',
    'operation.disabled': 'Disabled mobile operation',
    'operation.updated': 'Updated mobile operation',
    'admin.credentials.cleared': 'Cleared admin credentials'
  };

  if (labels[eventType]) {
    return labels[eventType];
  }

  return eventType
    .replace(/\./g, ' ')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function humanAuditTarget(row) {
  if (row.target_id) {
    return row.target_id;
  }

  if (row.target_type) {
    return row.target_type;
  }

  return '';
}

function auditRowsToCsv(rows) {
  const columns = [
    'Time',
    'Actor',
    'Actor Type',
    'Activity',
    'Target',
    'Result',
    'Details',
    'Event Type',
    'Target Type'
  ];

  const lines = [columns.join(',')];

  for (const row of rows) {
    const exportRow = {
      Time: row.created_at,
      Actor: row.actor_name || row.actor_type || '',
      'Actor Type': row.actor_type || '',
      Activity: humanAuditActivity(row),
      Target: humanAuditTarget(row),
      Result: row.result || '',
      Details: row.message || '',
      'Event Type': row.event_type || '',
      'Target Type': row.target_type || ''
    };

    lines.push(columns.map((column) => csvEscape(exportRow[column])).join(','));
  }

  return lines.join('\n') + '\n';
}

router.get('/audit-events', (req, res) => {
  try {
    const limit = Math.max(1, Math.min(Number(req.query.limit || 100), 500));

    res.json({
      ok: true,
      events: listAuditEvents(limit)
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err.message
    });
  }
});

router.get('/audit-events/export.csv', (req, res) => {
  const limit = Math.max(1, Math.min(Number(req.query.limit || 5000), 50000));
  const rows = listAuditEventsForExport(limit);
  const csv = auditRowsToCsv(rows);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="scottibyte-incus-mobile-audit-${stamp}.csv"`);
  res.send(csv);
});

router.get('/audit-events/export.json', (req, res) => {
  const limit = Math.max(1, Math.min(Number(req.query.limit || 5000), 50000));
  const rows = listAuditEventsForExport(limit).map((row) => ({
    ...row,
    metadata: row.metadata_json ? JSON.parse(row.metadata_json) : null
  }));

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="scottibyte-incus-mobile-audit-${stamp}.json"`);
  res.send(JSON.stringify(rows, null, 2));
});



function nowIso() {
  return new Date().toISOString();
}


router.get('/summary', async (req, res) => {
  try {
    const instances = await getAllInstances();
    const valid = instances.filter(i => !i.error);

    const running = valid.filter(i => i.status === 'Running').length;
    const stopped = valid.filter(i => i.status === 'Stopped').length;
    const notRunning = valid.length - running;

    res.json({
      ok: true,
      generated_at: new Date().toISOString(),
      summary: {
        containers_total: valid.filter(i => i.type === 'container').length,
        virtual_machines_total: valid.filter(i => i.type === 'virtual-machine').length,
        instances_total: valid.length,
        running,
        stopped,
        not_running: notRunning,
        errors: instances.filter(i => i.error).length
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/instances', async (req, res) => {
  try {
    const instances = await getAllInstances();

    res.json({
      ok: true,
      generated_at: new Date().toISOString(),
      count: instances.filter(i => !i.error).length,
      instances
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

function makeToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

router.get('/clients', (req, res) => {
  const clients = db.prepare(`
    SELECT
      id,
      device_id,
      device_name,
      display_name,
      app_version,
      status,
      role,
      created_at,
      approved_at,
      revoked_at,
      last_seen_at,
      last_ip,
      token_claimed_at
    FROM mobile_clients
    ORDER BY
      CASE status
        WHEN 'pending' THEN 1
        WHEN 'approved' THEN 2
        WHEN 'revoked' THEN 3
        ELSE 4
      END,
      created_at DESC
  `).all();

  res.json({
    ok: true,
    clients
  });
});

router.post('/clients/:id/approve', (req, res) => {
  const id = Number(req.params.id);
  const requestedRole = String(req.body.role || 'viewer').trim();

  const role = ['viewer', 'operator'].includes(requestedRole)
    ? requestedRole
    : 'viewer';

  const client = db.prepare(`
    SELECT id, device_id, device_name
    FROM mobile_clients
    WHERE id = ?
  `).get(id);

  if (!client) {
    return res.status(404).json({
      ok: false,
      error: 'Client not found'
    });
  }

  const token = makeToken();
  const tokenHash = hashToken(token);

  db.prepare(`
    UPDATE mobile_clients
    SET status = 'approved',
        role = ?,
        token_hash = ?,
        token_once = ?,
        token_claimed_at = NULL,
        approved_at = ?,
        revoked_at = NULL
    WHERE id = ?
  `).run(role, tokenHash, token, nowIso(), id);

  logAuditEvent({
    ...getAdminActor(req),
    event_type: 'client.approve',
    target_type: 'mobile_client',
    target_id: String(id),
    result: 'success',
    message: `Approved mobile client ${client.device_name || client.device_id} as ${role}`,
    metadata: {
      device_id: client.device_id,
      device_name: client.device_name,
      role
    }
  });

  res.json({
    ok: true,
    id,
    device_id: client.device_id,
    device_name: client.device_name,
    status: 'approved',
    role,
    message: 'Device approved. The phone will receive its token the next time it checks pairing status.'
  });
});


router.post('/clients/:id/rename', (req, res) => {
  const id = Number(req.params.id);
  const displayName = String(req.body.display_name ?? '').trim();

  if (!displayName) {
    return res.status(400).json({
      ok: false,
      error: 'Client name is required'
    });
  }

  if (displayName.length > 80) {
    return res.status(400).json({
      ok: false,
      error: 'Client name must be 80 characters or less'
    });
  }

  const client = db.prepare(`
    SELECT id, device_id, device_name, display_name
    FROM mobile_clients
    WHERE id = ?
  `).get(id);

  if (!client) {
    return res.status(404).json({
      ok: false,
      error: 'Client not found'
    });
  }

  const oldName =
    client.display_name ||
    client.device_name ||
    client.device_id;

  db.prepare(`
    UPDATE mobile_clients
    SET display_name = ?
    WHERE id = ?
  `).run(displayName, id);

  logAuditEvent({
    ...getAdminActor(req),
    event_type: 'client.rename',
    target_type: 'mobile_client',
    target_id: String(id),
    result: 'success',
    message: `Renamed mobile client ${oldName} to ${displayName}`,
    metadata: {
      device_id: client.device_id,
      device_name: client.device_name,
      old_display_name: oldName,
      new_display_name: displayName
    }
  });

  res.json({
    ok: true,
    id,
    display_name: displayName
  });
});


router.post('/clients/:id/revoke', (req, res) => {
  const id = Number(req.params.id);

  const client = db.prepare(`
    SELECT id, device_id, device_name, display_name, status, role
    FROM mobile_clients
    WHERE id = ?
  `).get(id);

  if (!client) {
    return res.status(404).json({
      ok: false,
      error: 'Client not found'
    });
  }

  db.prepare(`
    UPDATE mobile_clients
    SET status = 'revoked',
        token_hash = NULL,
        token_once = NULL,
        revoked_at = ?
    WHERE id = ?
  `).run(nowIso(), id);

  logAuditEvent({
    ...getAdminActor(req),
    event_type: 'client.revoke',
    target_type: 'mobile_client',
    target_id: String(id),
    result: 'success',
    message: `Revoked mobile client ${client.display_name || client.device_name || client.device_id}`,
    metadata: {
      device_id: client.device_id,
      device_name: client.device_name,
      display_name: client.display_name,
      previous_status: client.status,
      role: client.role
    }
  });

  res.json({
    ok: true,
    id,
    status: 'revoked'
  });
});


router.post('/clients/:id/reset-pairing', (req, res) => {
  const id = Number(req.params.id);

  const client = db.prepare(`
    SELECT id, device_id, device_name, display_name, status, role
    FROM mobile_clients
    WHERE id = ?
  `).get(id);

  if (!client) {
    return res.status(404).json({
      ok: false,
      error: 'Client not found'
    });
  }

  db.prepare(`
    UPDATE mobile_clients
    SET status = 'pending',
        role = 'viewer',
        token_hash = NULL,
        token_once = NULL,
        token_claimed_at = NULL,
        approved_at = NULL,
        revoked_at = NULL
    WHERE id = ?
  `).run(id);

  logAuditEvent({
    ...getAdminActor(req),
    event_type: 'client.reset_pairing',
    target_type: 'mobile_client',
    target_id: String(id),
    result: 'success',
    message: `Reset mobile client ${client.display_name || client.device_name || client.device_id} to pending pairing`,
    metadata: {
      device_id: client.device_id,
      device_name: client.device_name,
      display_name: client.display_name,
      previous_status: client.status,
      previous_role: client.role
    }
  });

  res.json({
    ok: true,
    id,
    status: 'pending',
    role: 'viewer',
    message: 'Client reset to pending pairing approval.'
  });
});


router.post('/clients/:id/role', (req, res) => {
  const id = Number(req.params.id);
  const requestedRole = String(req.body.role || '').trim();

  if (!['viewer', 'operator', 'admin'].includes(requestedRole)) {
    return res.status(400).json({
      ok: false,
      error: 'Role must be viewer, operator, or admin'
    });
  }

  const client = db.prepare(`
    SELECT id, device_id, device_name, display_name, status, role
    FROM mobile_clients
    WHERE id = ?
  `).get(id);

  if (!client) {
    return res.status(404).json({
      ok: false,
      error: 'Client not found'
    });
  }

  if (client.status !== 'approved') {
    return res.status(400).json({
      ok: false,
      error: 'Only approved clients can have their active role changed. Restore/reapprove the client first.'
    });
  }

  db.prepare(`
    UPDATE mobile_clients
    SET role = ?
    WHERE id = ?
  `).run(requestedRole, id);

  logAuditEvent({
    ...getAdminActor(req),
    event_type: 'client.role.changed',
    target_type: 'mobile_client',
    target_id: String(id),
    result: 'success',
    message: `Changed mobile client role from ${client.role} to ${requestedRole}`,
    metadata: {
      device_id: client.device_id,
      device_name: client.device_name,
      display_name: client.display_name,
      old_role: client.role,
      new_role: requestedRole
    }
  });

  res.json({
    ok: true,
    id,
    role: requestedRole
  });
});


router.get('/remotes', async (req, res) => {
  try {
    const inventory = await getRemoteInventory();
    const managed = await getRemotes(inventory);

    res.json({
      ok: true,
      managed,
      ignored: inventory.ignored
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err.message
    });
  }
});

router.post('/remotes', async (req, res) => {
  try {
    const result = await addRemoteViaSsh({
      name: req.body.name,
      host: req.body.host || req.body.addr,
      incus_port: req.body.incus_port,
      ssh_user: req.body.ssh_user,
      ssh_port: req.body.ssh_port,
      ssh_password: req.body.ssh_password,
      ssh_auth_method: req.body.ssh_auth_method,
      ssh_private_key: req.body.ssh_private_key,
      ssh_key_passphrase: req.body.ssh_key_passphrase,
      trust_name: req.body.trust_name
    });

    logAuditEvent({
      ...getAdminActor(req),
      event_type: 'remote.add',
      target_type: 'remote',
      target_id: result.name,
      result: 'success',
      message: `Added remote ${result.name}`,
      metadata: {
        addr: result.addr
      }
    });

    res.json({
      ok: true,
      remote: result
    });
  } catch (err) {
    logAuditEvent({
      ...getAdminActor(req),
      event_type: 'remote.add',
      target_type: 'remote',
      target_id: req.body?.name || null,
      result: 'failed',
      message: err.message
    });

    res.status(400).json({
      ok: false,
      error: err.message
    });
  }
});

router.post('/remotes/:name/test', async (req, res) => {
  const isAutomaticTest = String(req.query.source || '').toLowerCase() === 'auto';

  try {
    const result = await testRemote(req.params.name);

    /*
     * Automatic successful server checks are routine monitoring noise.
     * Keep the dashboard useful by auditing:
     * - manual server test success/failure
     * - automatic server test failures
     */
    if (!isAutomaticTest || !result.ok) {
      logAuditEvent({
        ...getAdminActor(req),
        event_type: 'remote.test',
        target_type: 'remote',
        target_id: req.params.name,
        result: result.ok ? 'success' : 'failed',
        message: result.ok
          ? `Server ${req.params.name} is reachable`
          : `Server ${req.params.name} test failed`,
        metadata: {
          ...result,
          source: isAutomaticTest ? 'auto' : 'manual'
        }
      });
    }

    /*
     * The diagnostic request itself completed successfully even when the
     * remote is offline or its cluster has no quorum. Return HTTP 200 so the
     * Admin Console can use the structured test status instead of replacing
     * it with a generic fetch error.
     */
    res.status(200).json({
      ok: true,
      test: result
    });
  } catch (err) {
    logAuditEvent({
      ...getAdminActor(req),
      event_type: 'remote.test',
      target_type: 'remote',
      target_id: req.params.name,
      result: 'failed',
      message: `Server ${req.params.name} test failed: ${err.message}`,
      metadata: {
        source: isAutomaticTest ? 'auto' : 'manual'
      }
    });

    res.status(400).json({
      ok: false,
      error: err.message
    });
  }
});

router.delete('/remotes/:name', async (req, res) => {
  try {
    const name = String(req.params.name || '').trim();

    if (['local', 'images'].includes(name)) {
      return res.status(400).json({
        ok: false,
        error: `Remote "${name}" is reserved and cannot be deleted here`
      });
    }

    const result = await removeRemote(name);

    logAuditEvent({
      ...getAdminActor(req),
      event_type: 'remote.delete',
      target_type: 'remote',
      target_id: name,
      result: 'success',
      message: `Deleted remote ${name}`
    });

    res.json({
      ok: true,
      result
    });
  } catch (err) {
    res.status(400).json({
      ok: false,
      error: err.message
    });
  }
});




router.get('/mobile-actions', (req, res) => {
  try {
    res.json({
      ok: true,
      mobile_actions: getMobileActionsStatus()
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err.message
    });
  }
});

router.post('/mobile-actions', (req, res) => {
  const enabled = Boolean(req.body?.enabled);

  try {
    const before = getMobileActionsStatus();
    const after = setMobileActionsServerEnabled(enabled);

    logAuditEvent({
      ...getAdminActor(req),
      event_type: enabled ? 'mobile_actions.enabled' : 'mobile_actions.disabled',
      target_type: 'mobile_actions',
      target_id: 'global',
      result: 'success',
      message: enabled
        ? 'Enabled global mobile actions from admin UI'
        : 'Disabled global mobile actions from admin UI',
      metadata: {
        previous: before,
        current: after
      }
    });

    res.json({
      ok: true,
      mobile_actions: after
    });
  } catch (err) {
    logAuditEvent({
      ...getAdminActor(req),
      event_type: enabled ? 'mobile_actions.enabled' : 'mobile_actions.disabled',
      target_type: 'mobile_actions',
      target_id: 'global',
      result: 'failed',
      message: err.message,
      metadata: {
        requested_enabled: enabled
      }
    });

    res.status(400).json({
      ok: false,
      error: err.message
    });
  }
});


router.get('/operations-preview', (req, res) => {
  try {
    const roles = ['viewer', 'operator', 'admin'];

    res.json({
      ok: true,
      preview: roles.map((role) => ({
        role,
        operations: listOperationDefinitionsForRole(role)
      }))
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err.message
    });
  }
});

router.get('/operations', (req, res) => {
  try {
    res.json({
      ok: true,
      mobile_actions: getMobileActionsStatus(),
      operations: listAllOperationDefinitions()
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err.message
    });
  }
});

router.post('/operations/:operationKey/enabled', (req, res) => {
  const operationKey = req.params.operationKey;
  const enabled = Boolean(req.body?.enabled);

  try {
    const before = listAllOperationDefinitions().find((op) => op.operation_key === operationKey);
    const op = setOperationEnabled(operationKey, enabled);

    logAuditEvent({
      ...getAdminActor(req),
      event_type: 'operation_definition.enabled',
      target_type: 'operation_definition',
      target_id: operationKey,
      result: 'success',
      message: `${enabled ? 'Enabled' : 'Disabled'} operation ${operationKey}`,
      metadata: {
        operation: operationKey,
        previous_enabled: before?.enabled,
        enabled
      }
    });

    res.json({
      ok: true,
      operation: op
    });
  } catch (err) {
    logAuditEvent({
      ...getAdminActor(req),
      event_type: 'operation_definition.enabled',
      target_type: 'operation_definition',
      target_id: operationKey,
      result: 'failed',
      message: err.message,
      metadata: {
        operation: operationKey,
        enabled
      }
    });

    res.status(400).json({
      ok: false,
      error: err.message
    });
  }
});

router.post('/operations/:operationKey/role', (req, res) => {
  const operationKey = req.params.operationKey;
  const roleRequired = String(req.body?.role_required || '').trim();

  try {
    const before = listAllOperationDefinitions().find((op) => op.operation_key === operationKey);
    const op = setOperationRole(operationKey, roleRequired);

    logAuditEvent({
      ...getAdminActor(req),
      event_type: 'operation_definition.role',
      target_type: 'operation_definition',
      target_id: operationKey,
      result: 'success',
      message: `Changed ${operationKey} required role to ${roleRequired}`,
      metadata: {
        operation: operationKey,
        previous_role_required: before?.role_required,
        role_required: roleRequired
      }
    });

    res.json({
      ok: true,
      operation: op
    });
  } catch (err) {
    logAuditEvent({
      ...getAdminActor(req),
      event_type: 'operation_definition.role',
      target_type: 'operation_definition',
      target_id: operationKey,
      result: 'failed',
      message: err.message,
      metadata: {
        operation: operationKey,
        role_required: roleRequired
      }
    });

    res.status(400).json({
      ok: false,
      error: err.message
    });
  }
});



router.post('/operations/dry-run', (req, res) => {
  const body = req.body || {};

  try {
    const result = dryRunOperationRequest({
      operation: body.operation,
      target_type: body.target_type,
      target_id: body.target_id,
      params: body.params || {}
    }, body.role || 'operator');

    logAuditEvent({
      ...getAdminActor(req),
      event_type: 'operation.dry_run',
      target_type: body.target_type || 'unknown',
      target_id: body.target_id || '',
      result: result.allowed ? 'success' : 'blocked',
      message: result.allowed
        ? `Dry run allowed for ${body.operation}`
        : `Dry run blocked for ${body.operation}: ${result.reason}`,
      metadata: {
        operation: body.operation,
        simulated_role: body.role || 'operator',
        dry_run: result
      }
    });

    res.json({
      ok: true,
      dry_run: result
    });
  } catch (err) {
    logAuditEvent({
      ...getAdminActor(req),
      event_type: 'operation.dry_run',
      target_type: body.target_type || 'unknown',
      target_id: body.target_id || '',
      result: 'failed',
      message: err.message,
      metadata: {
        operation: body.operation,
        simulated_role: body.role || 'operator'
      }
    });

    res.status(400).json({
      ok: false,
      error: err.message
    });
  }
});


module.exports = router;
