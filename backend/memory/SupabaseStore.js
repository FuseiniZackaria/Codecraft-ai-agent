const { createClient } = require('@supabase/supabase-js');
const canSeeLegacy = (ws) => require('../core/workspaceContext').canSeeLegacy(ws);

/**
 * SupabaseStore
 *
 * Real persistence backing the same interface MemoryStore exposes in-memory.
 * Tables come from database/schema.sql: tasks, agent_memory, reflections, audit_log.
 */
class SupabaseStore {
  constructor({ url, serviceKey }) {
    this.client = createClient(url, serviceKey);
  }

  // --- Task memory ---
  async saveTask(task, options = {}) {
    const { data, error } = await this.client
      .from('tasks')
      .insert({
        id: task.id,
        agent: task.agent,
        instruction: task.instruction,
        tool_call: task.toolCall || null,
        payload: task.payload || null,
        status: task.status,
        irreversible: !!task.irreversible,
        result: task.result || null,
        read: false,
        created_at: task.created_at,
        workspace_id: task.workspace_id || task.workspaceId || options.workspaceId || null,
      })
      .select()
      .single();

    if (error) throw new Error(`SupabaseStore.saveTask: ${error.message}`);
    return this._fromRow(data);
  }

  async getTask(id) {
    const { data, error } = await this.client.from('tasks').select('*').eq('id', id).maybeSingle();
    if (error) throw new Error(`SupabaseStore.getTask: ${error.message}`);
    return data ? this._fromRow(data) : null;
  }

  async updateTask(id, patch) {
    const row = {};
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.result !== undefined) row.result = patch.result;
    if (patch.payload !== undefined) row.payload = patch.payload;
    if (patch.read !== undefined) row.read = patch.read;
    row.updated_at = new Date().toISOString();

    const { data, error } = await this.client.from('tasks').update(row).eq('id', id).select().maybeSingle();
    if (error) throw new Error(`SupabaseStore.updateTask: ${error.message}`);
    return data ? this._fromRow(data) : null;
  }

  // Optional (all additive): limit, status (string or array), since (ISO,
  // created_at >=), lite (only the light columns + the failure message, no
  // payload / full result - for summaries like the assistant's read tools).
  async listTasks(options = {}) {
    const ws = options.workspaceId || options.workspace_id || null;
    const columns = options.lite
      ? 'id,agent,instruction,status,created_at,updated_at,workspace_id,result_error:result->>error,computer_for_user:payload->>forUserId'
      : '*';
    let query = this.client.from('tasks').select(columns).order('created_at', { ascending: false });
    if (ws) query = (await canSeeLegacy(ws)) ? query.or(`workspace_id.is.null,workspace_id.eq.${ws}`) : query.eq('workspace_id', ws);
    if (options.status) query = Array.isArray(options.status) ? query.in('status', options.status) : query.eq('status', options.status);
    if (options.since) query = query.gte('created_at', options.since);
    if (options.limit) query = query.limit(options.limit);
    const { data, error } = await query;
    if (error) throw new Error(`SupabaseStore.listTasks: ${error.message}`);
    if (options.lite) {
      return (data || []).map((row) => ({
        id: row.id, agent: row.agent, instruction: row.instruction, status: row.status,
        result: row.result_error ? { error: row.result_error } : null,
        created_at: row.created_at, updated_at: row.updated_at, workspace_id: row.workspace_id || null,
        // Set only on requests pinned to one person's own computer (core/computerOperator/taskPrivacy.js).
        ...(row.computer_for_user ? { computer_for_user: row.computer_for_user } : {}),
      }));
    }
    return (data || []).map((row) => this._fromRow(row));
  }

  async deleteTask(id) {
    await this.client.from('reflections').delete().eq('task_id', id);
    const { error } = await this.client.from('tasks').delete().eq('id', id);
    if (error) throw new Error(`SupabaseStore.deleteTask: ${error.message}`);
    return true;
  }

  // Only the caller's own workspace (and, for the owner, legacy rows) - never
  // every workspace's tasks.
  async markAllTasksRead(options = {}) {
    const ws = options.workspaceId || null;
    let query = this.client.from('tasks').update({ read: true, updated_at: new Date().toISOString() }).eq('read', false);
    if (ws) query = (await canSeeLegacy(ws)) ? query.or(`workspace_id.is.null,workspace_id.eq.${ws}`) : query.eq('workspace_id', ws);
    const { error } = await query;
    if (error) throw new Error(`SupabaseStore.markAllTasksRead: ${error.message}`);
    return true;
  }

  _fromRow(row) {
    return {
      id: row.id,
      agent: row.agent,
      instruction: row.instruction,
      toolCall: row.tool_call,
      payload: row.payload,
      status: row.status,
      irreversible: row.irreversible,
      result: row.result,
      read: !!row.read,
      created_at: row.created_at,
      updated_at: row.updated_at,
      workspace_id: row.workspace_id || null,
    };
  }

  // --- Agent memory ---
  async remember(agentName, entry) {
    const workspace_id = entry?.workspace_id || entry?.workspaceId || null;
    const { error } = await this.client.from('agent_memory').insert({ agent_name: agentName, entry, workspace_id });
    if (error) throw new Error(`SupabaseStore.remember: ${error.message}`);
  }

  async recall(agentName, limit = 20) {
    const { data, error } = await this.client
      .from('agent_memory')
      .select('entry, created_at')
      .eq('agent_name', agentName)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw new Error(`SupabaseStore.recall: ${error.message}`);
    return (data || []).reverse().map((r) => ({ ...r.entry, at: r.created_at }));
  }

  // --- Reflection memory ---
  async addReflection(agentName, taskId, note, options = {}) {
    const workspace_id = options.workspaceId || null;
    const { error } = await this.client.from('reflections').insert({
      agent_name: agentName,
      task_id: taskId,
      note,
      workspace_id,
    });
    if (error) throw new Error(`SupabaseStore.addReflection: ${error.message}`);
  }

  // --- Audit log ---
  async audit(actor, action, target, metadata = {}) {
    // workspace_id is a first-class column on audit_log, peeled off metadata
    // so Phase 2.3b stamping flows through to the row without renaming the
    // metadata JSON structure every call site depends on.
    const workspace_id = metadata?.workspaceId || metadata?.workspace_id || null;
    const { error } = await this.client.from('audit_log').insert({ actor, action, target, metadata, workspace_id });
    if (error) throw new Error(`SupabaseStore.audit: ${error.message}`);
  }

    async getAuditLog(limit = 100, options = {}) {
    const ws = options.workspaceId || options.workspace_id || null;
    let query = this.client
      .from('audit_log')
      .select('id,actor,action,target,metadata,workspace_id,created_at')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (ws) query = (await canSeeLegacy(ws)) ? query.or(`workspace_id.is.null,workspace_id.eq.${ws}`) : query.eq('workspace_id', ws);
    // Optional filters: taskId (metadata.taskId), since / until (ISO).
    if (options.taskId) query = query.eq('metadata->>taskId', options.taskId);
    if (options.since) query = query.gte('created_at', options.since);
    if (options.until) query = query.lte('created_at', options.until);
    const { data, error } = await query;
    if (error) throw new Error(`SupabaseStore.getAuditLog: ${error.message}`);
    // taskId only ever exists nested inside metadata in the database (it
    // has no own column) - but activityLog.js's live SSE events carry it
    // at the TOP level. Promoting it here makes historical and live events
    // the same shape, so Console.jsx's grouping-by-taskId logic treats
    // them identically instead of silently dumping all history into the
    // generic "System" bucket.
    return (data || []).reverse().map((r) => ({
      id: r.id,
      actor: r.actor,
      action: r.action,
      target: r.target,
      taskId: r.metadata?.taskId || null,
      metadata: r.metadata,
      at: r.created_at,
    }));
  }

  // --- Long-term memory (durable facts the user explicitly asks to remember) ---
  async addFact(fact, options = {}) {
    const { randomUUID } = require('crypto');
    const workspace_id = options.workspaceId || options.workspace_id || null;
    const { error } = await this.client.from('long_term_memory').insert({ id: randomUUID(), fact, workspace_id });
    if (error) throw new Error(`SupabaseStore.addFact: ${error.message}`);
  }

  // Phase 2.3c: pushes the workspace filter to Postgres so we don't drag the
  // whole fact set across the wire and then throw rows away client-side.
  // Legacy rows (workspace_id IS NULL) stay visible to every workspace so
  // nothing from before the migration disappears.
  async getFacts(limit = 50, options = {}) {
    const ws = options.workspaceId || options.workspace_id || null;
    let query = this.client
      .from('long_term_memory')
      .select('fact, created_at, workspace_id')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (ws) query = (await canSeeLegacy(ws)) ? query.or(`workspace_id.is.null,workspace_id.eq.${ws}`) : query.eq('workspace_id', ws);
    const { data, error } = await query;
    if (error) throw new Error(`SupabaseStore.getFacts: ${error.message}`);
    return (data || []).reverse().map((r) => ({ fact: r.fact, at: r.created_at, workspace_id: r.workspace_id }));
  }

  // --- Incoming WhatsApp messages (webhook dedup + record) ---
  async recordIncomingMessage(id, fromNumber, body) {
    const { data: existing } = await this.client.from('whatsapp_messages').select('id').eq('id', id).maybeSingle();
    if (existing) return { isNew: false };
    const { error } = await this.client.from('whatsapp_messages').insert({ id, from_number: fromNumber, body });
    if (error) throw new Error(`SupabaseStore.recordIncomingMessage: ${error.message}`);
    return { isNew: true };
  }

    async recordIncomingTelegramMessage(id, fromChatId, body) {
    const { data: existing } = await this.client.from('telegram_messages').select('id').eq('id', id).maybeSingle();
    if (existing) return { isNew: false };
    const { error } = await this.client.from('telegram_messages').insert({ id, from_chat_id: fromChatId, body });
    if (error) throw new Error(`SupabaseStore.recordIncomingTelegramMessage: ${error.message}`);
    return { isNew: true };
  }

  // --- Installed skills (Universal Skill Installer) ---
  async saveSkill(skill) {
    const workspace_id = skill.workspace_id || skill.workspaceId || null;
    const { error } = await this.client.from('skills').upsert({
      id: skill.id,
      name: skill.name,
      version: skill.version,
      author: skill.author,
      description: skill.description,
      manifest: skill.manifest,
      permissions: skill.permissions,
      status: skill.status,
      source_type: skill.sourceType,
      source_input: skill.sourceInput,
      source_path: skill.sourcePath,
      checksum: skill.checksum,
      installed_at: skill.installedAt,
      workspace_id,
      updated_at: new Date().toISOString(),
    });
    if (error) throw new Error(`SupabaseStore.saveSkill: ${error.message}`);
    return skill;
  }

  async getSkill(id) {
    const { data, error } = await this.client.from('skills').select('*').eq('id', id).maybeSingle();
    if (error) throw new Error(`SupabaseStore.getSkill: ${error.message}`);
    return data ? this._skillFromRow(data) : null;
  }

  // Phase 2.3c: pushes workspace scope to the DB. Legacy rows (null) stay
  // visible so nothing disappears. Columns listed explicitly to keep
  // Supabase traffic light; the Skills page doesn't need manifests or
  // permissions on the list view.
  async listSkills(options = {}) {
    const ws = options.workspaceId || options.workspace_id || null;
    let query = this.client
      .from('skills')
      .select('id,name,version,author,description,status,source_type,source_input,checksum,installed_at,updated_at,workspace_id')
      .order('installed_at', { ascending: false });
    if (ws) query = (await canSeeLegacy(ws)) ? query.or(`workspace_id.is.null,workspace_id.eq.${ws}`) : query.eq('workspace_id', ws);
    if (options.limit) query = query.limit(options.limit);
    const { data, error } = await query;
    if (error) throw new Error(`SupabaseStore.listSkills: ${error.message}`);
    return (data || []).map((r) => this._skillFromRow(r));
  }

  async updateSkill(id, patch) {
    const row = {};
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.version !== undefined) row.version = patch.version;
    if (patch.manifest !== undefined) row.manifest = patch.manifest;
    if (patch.permissions !== undefined) row.permissions = patch.permissions;
    if (patch.checksum !== undefined) row.checksum = patch.checksum;
    row.updated_at = new Date().toISOString();
    const { data, error } = await this.client.from('skills').update(row).eq('id', id).select().maybeSingle();
    if (error) throw new Error(`SupabaseStore.updateSkill: ${error.message}`);
    return data ? this._skillFromRow(data) : null;
  }

  async deleteSkill(id) {
    const { error } = await this.client.from('skills').delete().eq('id', id);
    if (error) throw new Error(`SupabaseStore.deleteSkill: ${error.message}`);
    return true;
  }

  _skillFromRow(row) {
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      author: row.author,
      description: row.description,
      manifest: row.manifest,
      permissions: row.permissions,
      status: row.status,
      sourceType: row.source_type,
      sourceInput: row.source_input,
      sourcePath: row.source_path,
      checksum: row.checksum,
      installedAt: row.installed_at,
      updatedAt: row.updated_at,
      workspace_id: row.workspace_id || null,
    };
  }

  // --- Workflows (scheduled recurring goals) ---
      async saveWorkflow(workflow) {
    const workspace_id = workflow.workspace_id || workflow.workspaceId || null;
    const { error } = await this.client.from('scheduled_workflows').upsert({
      id: workflow.id,
      name: workflow.name,
      goal: workflow.goal,
      schedule_type: workflow.scheduleType,
      interval_minutes: workflow.intervalMinutes ?? null,
      daily_time: workflow.dailyTime ?? null,
      days_of_week: workflow.daysOfWeek ?? null,
      enabled: workflow.enabled,
      last_run_at: workflow.lastRunAt ?? null,
      deliver_whatsapp_enabled: workflow.deliverWhatsappEnabled ?? false,
      deliver_whatsapp_to: workflow.deliverWhatsappTo ?? null,
      workspace_id,
      updated_at: new Date().toISOString(),
    });
    if (error) throw new Error(`SupabaseStore.saveWorkflow: ${error.message}`);
    return workflow;
  }

  async getWorkflow(id) {
    const { data, error } = await this.client.from('scheduled_workflows').select('*').eq('id', id).maybeSingle();
    if (error) throw new Error(`SupabaseStore.getWorkflow: ${error.message}`);
    return data ? this._workflowFromRow(data) : null;
  }

  // Phase 2.3c: push workspace filter to DB. Scheduler passes no scope so it
  // can tick every workspace's workflows in one query (and iterate per
  // workspace in code); routes pass req.user.workspaceId so admins only see
  // their own + legacy (null workspace_id) rows.
  async listWorkflows(options = {}) {
    const ws = options.workspaceId || options.workspace_id || null;
    let query = this.client
      .from('scheduled_workflows')
      .select('id,name,goal,schedule_type,interval_minutes,daily_time,days_of_week,enabled,last_run_at,deliver_whatsapp_enabled,deliver_whatsapp_to,workspace_id,created_at,updated_at')
      .order('created_at', { ascending: false });
    if (ws) query = (await canSeeLegacy(ws)) ? query.or(`workspace_id.is.null,workspace_id.eq.${ws}`) : query.eq('workspace_id', ws);
    if (options.limit) query = query.limit(options.limit);
    const { data, error } = await query;
    if (error) throw new Error(`SupabaseStore.listWorkflows: ${error.message}`);
    return (data || []).map((r) => this._workflowFromRow(r));
  }

      async updateWorkflow(id, patch) {
    const row = {};
    if (patch.enabled !== undefined) row.enabled = patch.enabled;
    if (patch.name !== undefined) row.name = patch.name;
    if (patch.goal !== undefined) row.goal = patch.goal;
    if (patch.scheduleType !== undefined) row.schedule_type = patch.scheduleType;
    if (patch.intervalMinutes !== undefined) row.interval_minutes = patch.intervalMinutes;
    if (patch.dailyTime !== undefined) row.daily_time = patch.dailyTime;
    if (patch.daysOfWeek !== undefined) row.days_of_week = patch.daysOfWeek;
    if (patch.lastRunAt !== undefined) row.last_run_at = patch.lastRunAt;
    if (patch.deliverWhatsappEnabled !== undefined) row.deliver_whatsapp_enabled = patch.deliverWhatsappEnabled;
    if (patch.deliverWhatsappTo !== undefined) row.deliver_whatsapp_to = patch.deliverWhatsappTo;
    row.updated_at = new Date().toISOString();
    const { data, error } = await this.client.from('scheduled_workflows').update(row).eq('id', id).select().maybeSingle();
    if (error) throw new Error(`SupabaseStore.updateWorkflow: ${error.message}`);
    return data ? this._workflowFromRow(data) : null;
  }

  async deleteWorkflow(id) {
    const { error } = await this.client.from('scheduled_workflows').delete().eq('id', id);
    if (error) throw new Error(`SupabaseStore.deleteWorkflow: ${error.message}`);
    return true;
  }

     _workflowFromRow(row) {
    return {
      id: row.id,
      name: row.name,
      goal: row.goal,
      scheduleType: row.schedule_type,
      intervalMinutes: row.interval_minutes,
      dailyTime: row.daily_time,
      daysOfWeek: row.days_of_week,
      enabled: row.enabled,
      lastRunAt: row.last_run_at,
      deliverWhatsappEnabled: row.deliver_whatsapp_enabled,
      deliverWhatsappTo: row.deliver_whatsapp_to,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      workspace_id: row.workspace_id || null,
    };
  }

  // --- Chat history (server-side persistence, survives refresh/device change) ---
  async addChatMessage(msg, options = {}) {
    const { data, error } = await this.client
      .from('chat_messages')
      .insert({
        role: msg.role,
        content: msg.content,
        attachment_names: msg.attachmentNames || [],
        task_id: msg.taskId || null,
        workspace_id: msg.workspace_id || msg.workspaceId || options.workspaceId || null,
      })
      .select()
      .maybeSingle();
    if (error) throw new Error(`SupabaseStore.addChatMessage: ${error.message}`);
    return this._chatMessageFromRow(data);
  }

  async listChatMessages(limit = 200, options = {}) {
    const ws = options.workspaceId || options.workspace_id || null;
    let query = this.client
      .from('chat_messages')
      .select('id,role,content,attachment_names,task_id,workspace_id,created_at')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (ws) query = (await canSeeLegacy(ws)) ? query.or(`workspace_id.is.null,workspace_id.eq.${ws}`) : query.eq('workspace_id', ws);
    const { data, error } = await query;
    if (error) throw new Error(`SupabaseStore.listChatMessages: ${error.message}`);
    return (data || []).reverse().map((r) => this._chatMessageFromRow(r));
  }

  _chatMessageFromRow(row) {
    return {
      id: row.id,
      role: row.role,
      content: row.content,
      attachmentNames: row.attachment_names || [],
      taskId: row.task_id,
      createdAt: row.created_at,
      workspace_id: row.workspace_id || null,
    };
  }

  // --- Assistant daily usage (soft cost cap) ---
  // One row per (day, workspace), keyed by usage_key = "<day>:<workspaceId|legacy>"
  // (migration 0003). A null workspace is the legacy single-tenant row.
  async getAssistantUsage(day, opts = {}) {
    const { data, error } = await this.client
      .from('assistant_usage_daily')
      .select('day, usd, input_tokens, output_tokens')
      .eq('usage_key', `${day}:${opts.workspaceId || 'legacy'}`)
      .maybeSingle();
    if (error) {
      // table may not exist yet - treat as empty rather than throwing
      if (/relation.*does not exist/i.test(error.message)) return null;
      throw new Error(`SupabaseStore.getAssistantUsage: ${error.message}`);
    }
    return data || null;
  }

  async upsertAssistantUsage(day, row, opts = {}) {
    const workspaceId = opts.workspaceId || row.workspace_id || null;
    const { error } = await this.client
      .from('assistant_usage_daily')
      .upsert(
        { day, ...row, workspace_id: workspaceId, usage_key: `${day}:${workspaceId || 'legacy'}`, updated_at: new Date().toISOString() },
        { onConflict: 'usage_key' }
      );
    if (error && !/relation.*does not exist/i.test(error.message)) {
      throw new Error(`SupabaseStore.upsertAssistantUsage: ${error.message}`);
    }
    return true;
  }

  // --- Workflow definitions (graph-based workflow engine, Phase 1) ---
  async saveWorkflowDefinition(def) {
    const workspace_id = def.workspace_id || def.workspaceId || null;
    const { error } = await this.client.from('workflow_definitions').upsert({
      id: def.id,
      name: def.name,
      graph: def.graph,
      enabled: def.enabled,
      schedule_type: def.scheduleType || null,
      interval_minutes: def.intervalMinutes ?? null,
      daily_time: def.dailyTime ?? null,
      days_of_week: def.daysOfWeek ?? null,
      watch_folder: def.watchFolder ?? null,
      last_run_at: def.lastRunAt ?? null,
      workspace_id,
      updated_at: new Date().toISOString(),
    });
    if (error) throw new Error(`SupabaseStore.saveWorkflowDefinition: ${error.message}`);
    return def;
  }

  async getWorkflowDefinition(id) {
    const { data, error } = await this.client.from('workflow_definitions').select('*').eq('id', id).maybeSingle();
    if (error) throw new Error(`SupabaseStore.getWorkflowDefinition: ${error.message}`);
    return data ? this._workflowDefFromRow(data) : null;
  }

  async listWorkflowDefinitions(options = {}) {
    const ws = options.workspaceId || options.workspace_id || null;
    // options.lite skips the (large) graph column.
    let query = this.client
      .from('workflow_definitions')
      .select(`id,name,enabled,schedule_type,interval_minutes,daily_time,days_of_week,watch_folder,last_run_at,workspace_id,created_at,updated_at${options.lite ? '' : ',graph'}`)
      .order('created_at', { ascending: false });
    if (ws) query = (await canSeeLegacy(ws)) ? query.or(`workspace_id.is.null,workspace_id.eq.${ws}`) : query.eq('workspace_id', ws);
    if (options.limit) query = query.limit(options.limit);
    const { data, error } = await query;
    if (error) throw new Error(`SupabaseStore.listWorkflowDefinitions: ${error.message}`);
    return (data || []).map((r) => this._workflowDefFromRow(r));
  }

  async updateWorkflowDefinition(id, patch) {
    const row = {};
    if (patch.name !== undefined) row.name = patch.name;
    if (patch.graph !== undefined) row.graph = patch.graph;
    if (patch.enabled !== undefined) row.enabled = patch.enabled;
    if (patch.scheduleType !== undefined) row.schedule_type = patch.scheduleType;
    if (patch.intervalMinutes !== undefined) row.interval_minutes = patch.intervalMinutes;
    if (patch.dailyTime !== undefined) row.daily_time = patch.dailyTime;
    if (patch.daysOfWeek !== undefined) row.days_of_week = patch.daysOfWeek;
    if (patch.watchFolder !== undefined) row.watch_folder = patch.watchFolder;
    if (patch.lastRunAt !== undefined) row.last_run_at = patch.lastRunAt;
    row.updated_at = new Date().toISOString();
    const { data, error } = await this.client.from('workflow_definitions').update(row).eq('id', id).select().maybeSingle();
    if (error) throw new Error(`SupabaseStore.updateWorkflowDefinition: ${error.message}`);
    return data ? this._workflowDefFromRow(data) : null;
  }

  async deleteWorkflowDefinition(id) {
    const { error } = await this.client.from('workflow_definitions').delete().eq('id', id);
    if (error) throw new Error(`SupabaseStore.deleteWorkflowDefinition: ${error.message}`);
    return true;
  }

  _workflowDefFromRow(row) {
    return {
      id: row.id,
      name: row.name,
      graph: row.graph,
      enabled: row.enabled,
      scheduleType: row.schedule_type,
      intervalMinutes: row.interval_minutes,
      dailyTime: row.daily_time,
      daysOfWeek: row.days_of_week,
      watchFolder: row.watch_folder,
      lastRunAt: row.last_run_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      workspace_id: row.workspace_id || null,
    };
  }

  // --- Workflow runs (execution state, including paused-for-approval) ---
  async saveWorkflowRun(run) {
    const workspace_id = run.workspace_id || run.workspaceId || null;
    const { error } = await this.client.from('workflow_runs').insert({
      id: run.id,
      workflow_id: run.workflowId,
      status: run.status,
      context: run.context || {},
      current_node_id: run.currentNodeId || null,
      paused_task_id: run.pausedTaskId || null,
      error: run.error || null,
      workspace_id,
    });
    if (error) throw new Error(`SupabaseStore.saveWorkflowRun: ${error.message}`);
    return run;
  }

  async getWorkflowRun(id) {
    const { data, error } = await this.client.from('workflow_runs').select('*').eq('id', id).maybeSingle();
    if (error) throw new Error(`SupabaseStore.getWorkflowRun: ${error.message}`);
    return data ? this._workflowRunFromRow(data) : null;
  }

  async updateWorkflowRun(id, patch) {
    const row = {};
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.context !== undefined) row.context = patch.context;
    if (patch.currentNodeId !== undefined) row.current_node_id = patch.currentNodeId;
    if (patch.pausedTaskId !== undefined) row.paused_task_id = patch.pausedTaskId;
    if (patch.error !== undefined) row.error = patch.error;
    if (patch.completedAt !== undefined) row.completed_at = patch.completedAt;
    const { data, error } = await this.client.from('workflow_runs').update(row).eq('id', id).select().maybeSingle();
    if (error) throw new Error(`SupabaseStore.updateWorkflowRun: ${error.message}`);
    return data ? this._workflowRunFromRow(data) : null;
  }

  // options (additive): workflowIds (only these workflows), since (ISO), limit,
  // lite (no context blob).
  async listWorkflowRuns(workflowId, options = {}) {
    const columns = options.lite ? 'id,workflow_id,status,current_node_id,error,started_at,completed_at,workspace_id' : '*';
    let query = this.client.from('workflow_runs').select(columns).order('started_at', { ascending: false });
    if (workflowId) query = query.eq('workflow_id', workflowId);
    if (options.workflowIds) query = query.in('workflow_id', options.workflowIds.length ? options.workflowIds : ['00000000-0000-0000-0000-000000000000']);
    if (options.since) query = query.gte('started_at', options.since);
    if (options.limit) query = query.limit(options.limit);
    const { data, error } = await query;
    if (error) throw new Error(`SupabaseStore.listWorkflowRuns: ${error.message}`);
    return (data || []).map((r) => this._workflowRunFromRow(r));
  }

  _workflowRunFromRow(row) {
    return {
      id: row.id,
      workflowId: row.workflow_id,
      status: row.status,
      context: row.context || {},
      currentNodeId: row.current_node_id,
      pausedTaskId: row.paused_task_id,
      error: row.error,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      workspace_id: row.workspace_id || null,
    };
  }

  // --- Outreach threads (see schema.sql / outreach_threads table) ---
  async createOutreachThread(row) {
    const { randomUUID } = require('crypto');
    const payload = {
      id: row.id || randomUUID(),
      thread_id: row.threadId || null,
      recipient_email: (row.recipientEmail || '').toLowerCase(),
      company_name: row.companyName || null,
      lead_id: row.leadId || null,
      agent_key: row.agentKey,
      campaign: row.campaign || null,
      outreach_status: row.outreachStatus || 'draft',
      last_message_id: row.lastMessageId || null,
      approved_task_id: row.approvedTaskId || null,
      workspace_id: row.workspace_id || row.workspaceId || null,
      metadata: row.metadata || {},
    };
    const { data, error } = await this.client.from('outreach_threads').insert(payload).select().maybeSingle();
    if (error) throw new Error(`SupabaseStore.createOutreachThread: ${error.message}`);
    return data ? this._outreachThreadFromRow(data) : null;
  }

  async getOutreachThreadByThreadId(threadId) {
    if (!threadId) return null;
    const { data, error } = await this.client
      .from('outreach_threads')
      .select('*')
      .eq('thread_id', threadId)
      .maybeSingle();
    if (error) throw new Error(`SupabaseStore.getOutreachThreadByThreadId: ${error.message}`);
    return data ? this._outreachThreadFromRow(data) : null;
  }

  async getOutreachThreadByApprovedTask(taskId) {
    if (!taskId) return null;
    const { data, error } = await this.client
      .from('outreach_threads')
      .select('*')
      .eq('approved_task_id', taskId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(`SupabaseStore.getOutreachThreadByApprovedTask: ${error.message}`);
    return data ? this._outreachThreadFromRow(data) : null;
  }

  async listOutreachThreadsByRecipient(email) {
    if (!email) return [];
    const { data, error } = await this.client
      .from('outreach_threads')
      .select('*')
      .eq('recipient_email', email.toLowerCase());
    if (error) throw new Error(`SupabaseStore.listOutreachThreadsByRecipient: ${error.message}`);
    return (data || []).map((r) => this._outreachThreadFromRow(r));
  }

  async updateOutreachThread(id, patch) {
    const row = { updated_at: new Date().toISOString() };
    if (patch.threadId !== undefined)       row.thread_id = patch.threadId;
    if (patch.recipientEmail !== undefined) row.recipient_email = patch.recipientEmail && patch.recipientEmail.toLowerCase();
    if (patch.companyName !== undefined)    row.company_name = patch.companyName;
    if (patch.leadId !== undefined)         row.lead_id = patch.leadId;
    if (patch.agentKey !== undefined)       row.agent_key = patch.agentKey;
    if (patch.campaign !== undefined)       row.campaign = patch.campaign;
    if (patch.outreachStatus !== undefined) row.outreach_status = patch.outreachStatus;
    if (patch.lastMessageId !== undefined)  row.last_message_id = patch.lastMessageId;
    if (patch.approvedTaskId !== undefined) row.approved_task_id = patch.approvedTaskId;
    if (patch.metadata !== undefined)       row.metadata = patch.metadata;
    const { data, error } = await this.client
      .from('outreach_threads')
      .update(row)
      .eq('id', id)
      .select()
      .maybeSingle();
    if (error) throw new Error(`SupabaseStore.updateOutreachThread: ${error.message}`);
    return data ? this._outreachThreadFromRow(data) : null;
  }

  async listOutreachThreads() {
    const { data, error } = await this.client.from('outreach_threads').select('*');
    if (error) throw new Error(`SupabaseStore.listOutreachThreads: ${error.message}`);
    return (data || []).map((r) => this._outreachThreadFromRow(r));
  }

  _outreachThreadFromRow(row) {
    return {
      id: row.id,
      threadId: row.thread_id,
      recipientEmail: row.recipient_email,
      companyName: row.company_name,
      leadId: row.lead_id,
      agentKey: row.agent_key,
      campaign: row.campaign,
      outreachStatus: row.outreach_status,
      lastMessageId: row.last_message_id,
      approvedTaskId: row.approved_task_id,
      workspace_id: row.workspace_id || null,
      metadata: row.metadata || {},
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // --- Briefing runs (memory across BriefingAgent runs, for trend comparison) ---
  async saveBriefingRun(run) {
    const { randomUUID } = require('crypto');
    const workspace_id = run.workspace_id || run.workspaceId || null;
    const { data, error } = await this.client
      .from('briefing_runs')
      .insert({
        id: run.id || randomUUID(),
        goal: run.goal,
        workflow_id: run.workflowId || null,
        output: run.output,
        workspace_id,
      })
      .select()
      .maybeSingle();
    if (error) throw new Error(`SupabaseStore.saveBriefingRun: ${error.message}`);
    return this._briefingRunFromRow(data);
  }

  // Scoping: when a workspaceId is supplied, prefer runs stamped to that
  // workspace; fall back to a legacy (null) match on the same goal so the
  // first briefing after upgrading still finds its predecessor.
  async getLatestBriefingRun(goal, options = {}) {
    const ws = options.workspaceId || options.workspace_id || null;
    let query = this.client
      .from('briefing_runs')
      .select('id,goal,workflow_id,output,workspace_id,created_at')
      .eq('goal', goal)
      .order('created_at', { ascending: false })
      .limit(1);
    if (ws) query = (await canSeeLegacy(ws)) ? query.or(`workspace_id.is.null,workspace_id.eq.${ws}`) : query.eq('workspace_id', ws);
    const { data, error } = await query.maybeSingle();
    if (error) throw new Error(`SupabaseStore.getLatestBriefingRun: ${error.message}`);
    return data ? this._briefingRunFromRow(data) : null;
  }

  _briefingRunFromRow(row) {
    return {
      id: row.id,
      goal: row.goal,
      workflowId: row.workflow_id,
      output: row.output,
      createdAt: row.created_at,
      workspace_id: row.workspace_id || null,
    };
  }

  // --- Briefing articles (individual sources collected per run, powers the political intelligence dashboard) ---
  async saveBriefingArticles(articles, options = {}) {
    if (!articles || articles.length === 0) return [];
    const fallbackWs = options.workspaceId || options.workspace_id || null;
    const rows = articles.map((a) => ({
      workflow_goal: a.workflowGoal,
      topic: a.topic || null,
      title: a.title,
      url: a.url,
      source_domain: a.sourceDomain || null,
      summary: a.summary || null,
      workspace_id: a.workspace_id || a.workspaceId || fallbackWs || null,
    }));
    // ignoreDuplicates skips rows that collide with the dedup unique index
    // (same goal+url+day) rather than failing the whole batch - the same
    // article resurfacing across quick successive runs is expected and
    // should not error or double-count.
    const { data, error } = await this.client
      .from('briefing_articles')
      .upsert(rows, { onConflict: 'workflow_goal,url,collected_date', ignoreDuplicates: true })
      .select();
    if (error) throw new Error(`SupabaseStore.saveBriefingArticles: ${error.message}`);
    return (data || []).map((r) => this._briefingArticleFromRow(r));
  }

  async getBriefingArticles(workflowGoal, { sinceDays, workspaceId, workspace_id } = {}) {
    const ws = workspaceId || workspace_id || null;
    let query = this.client
      .from('briefing_articles')
      .select('id,workflow_goal,topic,title,url,source_domain,summary,collected_at,workspace_id')
      .eq('workflow_goal', workflowGoal)
      .order('collected_at', { ascending: false });
    if (sinceDays) {
      const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000).toISOString();
      query = query.gte('collected_at', since);
    }
    if (ws) query = (await canSeeLegacy(ws)) ? query.or(`workspace_id.is.null,workspace_id.eq.${ws}`) : query.eq('workspace_id', ws);
    const { data, error } = await query;
    if (error) throw new Error(`SupabaseStore.getBriefingArticles: ${error.message}`);
    return (data || []).map((r) => this._briefingArticleFromRow(r));
  }

  _briefingArticleFromRow(row) {
    return {
      id: row.id,
      workflowGoal: row.workflow_goal,
      topic: row.topic,
      title: row.title,
      url: row.url,
      sourceDomain: row.source_domain,
      summary: row.summary,
      collectedAt: row.collected_at,
      workspace_id: row.workspace_id || null,
    };
  }

  // --- Business profile (Phase 2.4) ---
  //
  // The row is created by migration 0001 (one per workspace), so GET
  // normally returns an object; it's still possible for the row not to
  // exist (fresh workspace, legacy install), in which case we return null
  // and the caller falls back to env/business.json defaults.
  async getBusinessProfile({ workspaceId, workspace_id } = {}) {
    const ws = workspaceId || workspace_id || null;
    if (!ws) return null;
    const { data, error } = await this.client
      .from('business_profile')
      .select('*')
      .eq('workspace_id', ws)
      .maybeSingle();
    if (error) throw new Error(`SupabaseStore.getBusinessProfile: ${error.message}`);
    return data || null;
  }

  async updateBusinessProfile(patch = {}, { workspaceId, workspace_id } = {}) {
    const ws = workspaceId || workspace_id || patch?.workspace_id || null;
    if (!ws) throw new Error('SupabaseStore.updateBusinessProfile requires a workspaceId');
    // Only let callers set the columns the schema actually knows - a stray
    // key from the frontend must never land as a Postgres error.
    const ALLOWED = new Set([
      'display_name', 'business_name', 'title', 'business_email',
      'extra_email_addresses', 'phone', 'whatsapp', 'website', 'location',
      'offers', 'signature', 'tone', 'logo_url',
    ]);
    const row = { workspace_id: ws, updated_at: new Date().toISOString() };
    for (const [k, v] of Object.entries(patch)) {
      if (ALLOWED.has(k)) row[k] = v;
    }
    const { data, error } = await this.client
      .from('business_profile')
      .upsert(row, { onConflict: 'workspace_id' })
      .select()
      .maybeSingle();
    if (error) throw new Error(`SupabaseStore.updateBusinessProfile: ${error.message}`);
    return data;
  }

  // --- Workspace connections (Phase 2.5) ---
  async getWorkspaceConnection(workspaceId, provider) {
    if (!workspaceId || !provider) return null;
    const { data, error } = await this.client
      .from('workspace_connections')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('provider', provider)
      .maybeSingle();
    if (error) throw new Error(`SupabaseStore.getWorkspaceConnection: ${error.message}`);
    return data || null;
  }

  async listWorkspaceConnections(workspaceId) {
    if (!workspaceId) return [];
    const { data, error } = await this.client
      .from('workspace_connections')
      .select('*')
      .eq('workspace_id', workspaceId)
      .order('provider');
    if (error) throw new Error(`SupabaseStore.listWorkspaceConnections: ${error.message}`);
    return data || [];
  }

  async upsertWorkspaceConnection(workspaceId, provider, row) {
    if (!workspaceId || !provider) throw new Error('workspaceId and provider required');
    const payload = {
      workspace_id: workspaceId,
      provider,
      composio_account_id: row.composio_account_id || null,
      provider_meta: row.provider_meta || {},
      status: row.status || 'connected',
      connected_email: row.connected_email || null,
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await this.client
      .from('workspace_connections')
      .upsert(payload, { onConflict: 'workspace_id,provider' })
      .select()
      .maybeSingle();
    if (error) throw new Error(`SupabaseStore.upsertWorkspaceConnection: ${error.message}`);
    return data;
  }

  async deleteWorkspaceConnection(workspaceId, provider) {
    const { error } = await this.client
      .from('workspace_connections')
      .delete()
      .eq('workspace_id', workspaceId)
      .eq('provider', provider);
    if (error) throw new Error(`SupabaseStore.deleteWorkspaceConnection: ${error.message}`);
    return true;
  }

  async findConnectionByWebhookToken(provider, webhookToken) {
    if (!webhookToken) return null;
    const { data, error } = await this.client
      .from('workspace_connections')
      .select('*')
      .eq('provider', provider)
      .eq('provider_meta->>webhook_token', webhookToken)
      .maybeSingle();
    if (error) throw new Error(`SupabaseStore.findConnectionByWebhookToken: ${error.message}`);
    return data || null;
  }

  // Every workspace's row for one provider - for background jobs (the
  // client tracker) that then run per workspace.
  async listConnectionsByProvider(provider) {
    const { data, error } = await this.client
      .from('workspace_connections')
      .select('*')
      .eq('provider', provider);
    if (error) throw new Error(`SupabaseStore.listConnectionsByProvider: ${error.message}`);
    return data || [];
  }

  // --- Security events and account locks (core/security, migration 0015) ---
  async saveSecurityEvent(row) {
    const { error } = await this.client.from('security_events').insert(row);
    if (error) throw new Error(`SupabaseStore.saveSecurityEvent: ${error.message}`);
    return row;
  }

  async listSecurityEvents({ type = null, limit = 100 } = {}) {
    let q = this.client.from('security_events').select('*').order('created_at', { ascending: false }).limit(limit);
    if (type) q = q.eq('type', type);
    const { data, error } = await q;
    if (error) throw new Error(`SupabaseStore.listSecurityEvents: ${error.message}`);
    return data || [];
  }

  async deleteSecurityEventsBefore(iso) {
    const { error, count } = await this.client.from('security_events').delete({ count: 'exact' }).lt('created_at', iso);
    if (error) throw new Error(`SupabaseStore.deleteSecurityEventsBefore: ${error.message}`);
    return count || 0;
  }

  async upsertAccountLock(row) {
    const full = { cleared_by: null, cleared_at: null, ...row };
    const { error } = await this.client.from('account_locks').upsert(full, { onConflict: 'email' });
    if (error) throw new Error(`SupabaseStore.upsertAccountLock: ${error.message}`);
    return full;
  }

  async clearAccountLock(email, { clearedBy = null } = {}) {
    const { data, error } = await this.client.from('account_locks')
      .update({ cleared_by: clearedBy, cleared_at: new Date().toISOString() }).eq('email', email).select().maybeSingle();
    if (error) throw new Error(`SupabaseStore.clearAccountLock: ${error.message}`);
    return data;
  }

  async getAccountLock(email) {
    const { data, error } = await this.client.from('account_locks').select('*').eq('email', email).maybeSingle();
    if (error) throw new Error(`SupabaseStore.getAccountLock: ${error.message}`);
    return data;
  }

  /** Locks not cleared and not past their end time (locked_until null = until unlocked). */
  async listActiveAccountLocks() {
    const { data, error } = await this.client.from('account_locks').select('*').is('cleared_at', null)
      .or(`locked_until.is.null,locked_until.gt.${new Date().toISOString()}`);
    if (error) throw new Error(`SupabaseStore.listActiveAccountLocks: ${error.message}`);
    return data || [];
  }
}

module.exports = SupabaseStore;