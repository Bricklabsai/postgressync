// Modal logic for creating orphaned types
function showCreateTypeModal(typeName) {
    const modal = document.getElementById('create-type-modal');
    const body = document.getElementById('create-type-modal-body');
    body.innerHTML = `<div style='margin-bottom:12px;'>You are about to create the missing custom type <code>${escapeHtml(typeName)}</code> in the source database.<br><br><strong>Warning:</strong> Creating a type without proper definition may affect data access, compatibility, and application logic. Please review the type requirements and confirm.<br><br>Type will be created as a basic placeholder (empty composite type). You should update its definition as needed.</div>`;
    modal.style.display = 'block';
    modal.setAttribute('data-type', typeName || '');
}

document.addEventListener('DOMContentLoaded', () => {
    // Modal close
    const closeBtn = document.getElementById('close-create-type-modal');
    if (closeBtn) closeBtn.onclick = () => {
        document.getElementById('create-type-modal').style.display = 'none';
    };
    // Modal cancel
    const cancelBtn = document.getElementById('cancel-create-type-btn');
    if (cancelBtn) cancelBtn.onclick = () => {
        document.getElementById('create-type-modal').style.display = 'none';
    };
    // Modal confirm
    const confirmBtn = document.getElementById('confirm-create-type-btn');
    if (confirmBtn) confirmBtn.onclick = async () => {
        const modal = document.getElementById('create-type-modal');
        const typeName = modal.getAttribute('data-type');
        modal.style.display = 'none';
        showLoading('Creating custom type...', `Type: ${typeName}`);
        try {
            // Call backend API to create type
            const response = await fetch(`${API_BASE}/create-type`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ typeName })
            });
            const result = await parseJsonResponse(response);
            if (result.success) {
                showAlert('success', `<strong>Type Created!</strong><br>Type <code>${escapeHtml(typeName)}</code> was created as a placeholder. Please review and update its definition as needed.`);
            } else {
                showAlert('danger', `<strong>Type Creation Failed</strong><br>${escapeHtml(result.error || 'Unknown error')}`);
            }
        } catch (error) {
            showAlert('danger', `<strong>Type Creation Error</strong><br>${escapeHtml(error && error.message ? error.message : String(error))}`);
        } finally {
            hideLoading();
        }
    };
});
// Use current origin so it works behind proxy or different port
const API_BASE = (typeof window !== 'undefined' && window.location && window.location.origin
  ? window.location.origin
  : 'http://localhost:3000') + '/api';

/** Parse JSON from response; on HTTP error or invalid JSON return { success: false, error: string } */
async function parseJsonResponse(response) {
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch (_) {
    return { success: false, error: response.ok ? 'Invalid response from server' : (text || response.statusText || `HTTP ${response.status}`) };
  }
  if (!response.ok) {
    return { success: false, error: data.error || data.message || response.statusText || `HTTP ${response.status}` };
  }
  return data;
}

function escapeHtml(s) {
  if (s == null) return '';
  const t = String(s);
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

let sourceConnected = false;
let destConnected = false;
let comparisonResult = null;
let savedConnections = [];

// Load saved connections on startup
loadSavedConnections();

// Track manual SSL checkbox changes
document.addEventListener('DOMContentLoaded', () => {
    ['source-ssl', 'dest-ssl'].forEach(id => {
        const checkbox = document.getElementById(id);
        if (checkbox) {
            checkbox.addEventListener('change', () => {
                checkbox.setAttribute('data-user-changed', 'true');
            });
        }
    });
    
    // Auto-detect SSL when host changes
    ['source-host', 'dest-host'].forEach(id => {
        const input = document.getElementById(id);
        const type = id.split('-')[0];
        if (input) {
            input.addEventListener('blur', () => {
                const host = cleanHostname(input.value);
                const sslCheckbox = document.getElementById(`${type}-ssl`);
                if (shouldAutoEnableSSL(host) && !sslCheckbox.hasAttribute('data-user-changed')) {
                    sslCheckbox.checked = true;
                    showAlert('info', `🔒 SSL/TLS auto-enabled for cloud provider: ${host.split('.').slice(-3).join('.')}`);
                }
            });
        }
    });
});

function cleanHostname(host) {
    if (!host) return host;
    // Remove protocol prefixes and trailing slashes
    return host.replace(/^(https?:\/\/|postgresql:\/\/|postgres:\/\/)/, '').replace(/\/$/, '');
}

function shouldAutoEnableSSL(host) {
    if (!host) return false;
    const cloudProviders = [
        'rds.amazonaws.com',
        'azure.com',
        'database.windows.net',
        'digitalocean.com',
        'supabase.co',
        'neon.tech',
        'railway.app',
        'render.com'
    ];
    return cloudProviders.some(provider => host.includes(provider));
}

function getConnectionData(type) {
    const host = cleanHostname(document.getElementById(`${type}-host`).value);
    const sslCheckbox = document.getElementById(`${type}-ssl`);
    
    // Auto-enable SSL for cloud providers if not manually unchecked
    if (shouldAutoEnableSSL(host) && !sslCheckbox.hasAttribute('data-user-changed')) {
        sslCheckbox.checked = true;
    }
    
    return {
        name: document.getElementById(`${type}-name`).value,
        host: host,
        port: document.getElementById(`${type}-port`).value,
        database: document.getElementById(`${type}-database`).value,
        user: document.getElementById(`${type}-user`).value,
        password: document.getElementById(`${type}-password`).value,
        ssl: sslCheckbox.checked
    };
}

// Alias for getConnectionData (used in some functions)
function getDbConfig(type) {
    return getConnectionData(type);
}

function updateStatusIndicator(type, status) {
    const indicator = document.getElementById(`${type}-status`);
    indicator.className = `status-indicator ${status}`;
}

async function testConnection(type) {
    const data = getConnectionData(type);
    const dbName = type === 'source' ? 'Source' : 'Destination';
    updateStatusIndicator(type, 'testing');
    showLoading(`Testing ${dbName} Connection...`, `Connecting to ${data.host}:${data.port}/${data.database}`);
    try {
        const response = await fetch(`${API_BASE}/test-connection`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });
        const result = await parseJsonResponse(response);
        if (result.success) {
            updateStatusIndicator(type, 'connected');
            if (type === 'source') sourceConnected = true;
            if (type === 'dest') destConnected = true;
            showAlert('success', `<strong>${dbName} Connected!</strong><br>Database: ${escapeHtml(data.database)}<br>Host: ${escapeHtml(data.host)}<br>Version: ${escapeHtml(result.version || 'PostgreSQL')}`);
            updateTransferButtons();
        } else {
            updateStatusIndicator(type, 'disconnected');
            if (type === 'source') sourceConnected = false;
            if (type === 'dest') destConnected = false;
            showAlert('danger', `<strong>Connection Failed</strong><br>${escapeHtml(result.error || 'Unknown error')}`);
        }
    } catch (error) {
        updateStatusIndicator(type, 'disconnected');
        if (type === 'source') sourceConnected = false;
        if (type === 'dest') destConnected = false;
        showAlert('danger', `<strong>Connection Error</strong><br>${escapeHtml(error && error.message ? error.message : String(error))}`);
    } finally {
        hideLoading();
    }
}

async function saveConnection(type) {
    const data = getConnectionData(type);
    
    if (!data.name) {
        showAlert('warning', '<strong>Connection Name Required</strong><br>Please enter a name for this connection before saving.');
        return;
    }
    
    showLoading('Saving Connection...', `Saving "${escapeHtml(data.name)}"`);
    try {
        const response = await fetch(`${API_BASE}/connections`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });
        const result = await parseJsonResponse(response);
        if (result.success) {
            showAlert('success', `<strong>Connection Saved!</strong><br>"${escapeHtml(data.name)}" is now available in the dropdown.`);
            await loadSavedConnections();
        } else {
            showAlert('danger', `<strong>Save Failed</strong><br>${escapeHtml(result.error || 'Unknown error')}`);
        }
    } catch (error) {
        showAlert('danger', `<strong>Save Error</strong><br>${escapeHtml(error && error.message ? error.message : String(error))}`);
    } finally {
        hideLoading();
    }
}

async function loadSavedConnections() {
    try {
        const response = await fetch(`${API_BASE}/connections`);
        const result = await response.json();
        
        if (result.success) {
            savedConnections = result.connections;
            
            // Update dropdowns
            const sourceSelect = document.getElementById('source-saved');
            const destSelect = document.getElementById('dest-saved');
            
            sourceSelect.innerHTML = '<option value="">-- Select a saved connection --</option>';
            destSelect.innerHTML = '<option value="">-- Select a saved connection --</option>';
            
            result.connections.forEach(conn => {
                const option = `<option value="${conn.name}">${conn.name} (${conn.host}:${conn.port}/${conn.database})</option>`;
                sourceSelect.innerHTML += option;
                destSelect.innerHTML += option;
            });
        }
    } catch (error) {
        console.error('Failed to load saved connections:', error);
    }
}

async function loadConnection(type, name) {
    if (!name) return;
    
    try {
        const response = await fetch(`${API_BASE}/connections/${name}`);
        const result = await response.json();
        
        if (result.success) {
            const conn = result.connection;
            document.getElementById(`${type}-name`).value = conn.name;
            document.getElementById(`${type}-host`).value = conn.host;
            document.getElementById(`${type}-port`).value = conn.port;
            document.getElementById(`${type}-database`).value = conn.database;
            document.getElementById(`${type}-user`).value = conn.user;
            document.getElementById(`${type}-password`).value = conn.password;
            
            // Load SSL setting or auto-detect
            const sslCheckbox = document.getElementById(`${type}-ssl`);
            if (conn.ssl !== undefined) {
                sslCheckbox.checked = conn.ssl;
            } else {
                sslCheckbox.checked = shouldAutoEnableSSL(conn.host);
            }
            sslCheckbox.removeAttribute('data-user-changed');
            
            showAlert('info', `📋 Loaded connection "${conn.name}"`);
        }
    } catch (error) {
        showAlert('danger', `❌ Failed to load connection: ${error.message}`);
    }
}

async function compareSchemas() {
    if (!sourceConnected || !destConnected) {
        showAlert('warning', '<strong>Connections Required</strong><br>Please test both source and destination connections first.');
        return;
    }
    const resultsDiv = document.getElementById('results');
    resultsDiv.innerHTML = '';
    showLoading('Comparing Schemas...', 'Analyzing database structures...');
    try {
        const source = getConnectionData('source');
        const destination = getConnectionData('dest');
        const response = await fetch(`${API_BASE}/compare-schemas`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source, destination })
        });
        const result = await parseJsonResponse(response);
        if (result.success) {
            comparisonResult = result.comparison;
            displayComparisonResults(result);
            updateTransferButtons();
        } else {
            showAlert('danger', `<strong>Comparison Failed</strong><br>${escapeHtml(result.error || 'Unknown error')}`);
        }
    } catch (error) {
        showAlert('danger', `<strong>Schema Comparison Failed</strong><br>${escapeHtml(error && error.message ? error.message : String(error))}`);
    } finally {
        hideLoading();
    }
}

function displayComparisonResults(result) {
    const { comparison, sourceTableCount, destTableCount } = result;
    const resultsDiv = document.getElementById('results');
    
    let html = '<div class="comparison-results">';
    html += '<h4>📊 Schema Comparison Results</h4>';
    
    // Summary
    html += `<div class="alert ${comparison.compatible ? 'alert-success' : 'alert-warning'}">`;
    html += `<strong>Source:</strong> ${sourceTableCount} tables | `;
    html += `<strong>Destination:</strong> ${destTableCount} tables<br>`;
    html += `<strong>Status:</strong> ${comparison.compatible ? '✅ Schemas are compatible' : '⚠️ Schemas have differences'}`;
    if (comparison.hasDestructiveChanges) {
        html += '<br><strong style="color: #dc3545;">⚠️ WARNING: Some changes are DESTRUCTIVE</strong>';
    }
    html += '</div>';
    
    // Differences
    if (comparison.differences.length > 0) {
        html += '<h5 style="margin-top: 20px; color: #dc3545;">❌ Differences (Must be addressed):</h5>';
        comparison.differences.forEach(diff => {
            const className = diff.destructive ? 'error' : 'warning';
            html += `<div class="diff-item ${className}">`;
            html += `<strong>${diff.type}</strong>: ${diff.message}<br>`;
            html += `<small>Action: ${diff.action}</small>`;
            if (diff.destructive) {
                html += ' <strong style="color: #dc3545;">(⚠️ DESTRUCTIVE)</strong>';
            }
            html += '</div>';
        });
    }
    
    // Warnings
    if (comparison.warnings.length > 0) {
        html += '<h5 style="margin-top: 20px; color: #856404;">⚠️ Warnings (FYI):</h5>';
        comparison.warnings.forEach(warning => {
            html += `<div class="diff-item warning">`;
            html += `<strong>${warning.type}</strong>: ${warning.message}`;
            html += '</div>';
        });
    }

    // Column comparison by table (source vs destination)
    if (comparison.columnDiffs && Object.keys(comparison.columnDiffs).length > 0) {
        html += '<h5 style="margin-top: 20px;">📋 Column Comparison by Table</h5>';
        for (const [tableName, diffs] of Object.entries(comparison.columnDiffs)) {
            html += '<div style="margin: 15px 0; border: 1px solid #dee2e6; border-radius: 6px; overflow: hidden;">';
            html += `<div style="background: #f8f9fa; padding: 10px 15px; font-weight: bold;">${tableName}</div>`;
            html += '<table style="width: 100%; border-collapse: collapse; font-size: 0.9em;">';
            html += '<thead><tr style="background: #e9ecef;"><th style="padding: 8px 12px; text-align: left; border: 1px solid #dee2e6;">Column</th><th style="padding: 8px 12px; text-align: left; border: 1px solid #dee2e6;">Source</th><th style="padding: 8px 12px; text-align: left; border: 1px solid #dee2e6;">Destination</th><th style="padding: 8px 12px; text-align: left; border: 1px solid #dee2e6;">Status</th></tr></thead><tbody>';
            const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            diffs.missingInDest.forEach(c => {
                html += `<tr style="background: #fff3cd;"><td style="padding: 8px 12px; border: 1px solid #dee2e6;"><code>${esc(c.name)}</code></td><td style="padding: 8px 12px; border: 1px solid #dee2e6;">${esc(c.type)}</td><td style="padding: 8px 12px; border: 1px solid #dee2e6;">—</td><td style="padding: 8px 12px; border: 1px solid #dee2e6;"><span style="color: #856404;">Missing in dest</span></td></tr>`;
            });
            diffs.missingInSource.forEach(c => {
                html += `<tr style="background: #fff8e6;"><td style="padding: 8px 12px; border: 1px solid #dee2e6;"><code>${esc(c.name)}</code></td><td style="padding: 8px 12px; border: 1px solid #dee2e6;">—</td><td style="padding: 8px 12px; border: 1px solid #dee2e6;">${esc(c.type)}</td><td style="padding: 8px 12px; border: 1px solid #dee2e6;"><span style="color: #856404;">Extra in dest</span></td></tr>`;
            });
            diffs.typeMismatches.forEach(c => {
                html += `<tr style="background: #f8d7da;"><td style="padding: 8px 12px; border: 1px solid #dee2e6;"><code>${esc(c.name)}</code></td><td style="padding: 8px 12px; border: 1px solid #dee2e6;">${esc(c.sourceType)}</td><td style="padding: 8px 12px; border: 1px solid #dee2e6;">${esc(c.destType)}</td><td style="padding: 8px 12px; border: 1px solid #dee2e6;"><span style="color: #dc3545;">Type mismatch</span></td></tr>`;
            });
            html += '</tbody></table></div>';
        }
    }
    
    if (comparison.differences.length === 0 && comparison.warnings.length === 0) {
        html += '<div class="alert alert-success" style="margin-top: 20px;">';
        html += '✅ Schemas are identical! You can proceed with data transfer.';
        html += '</div>';
    }
    
    html += '</div>';
    resultsDiv.innerHTML = html;
}

function updateTransferButtons() {
    const bothConnected = sourceConnected && destConnected;
    const schemaBtn = document.getElementById('transfer-schema-btn');
    const dataBtn = document.getElementById('transfer-data-btn');
    const bothBtn = document.getElementById('transfer-both-btn');
    const optionsDiv = document.getElementById('transfer-options');
    
    schemaBtn.disabled = !bothConnected;
    dataBtn.disabled = !bothConnected || !comparisonResult;
    bothBtn.disabled = !bothConnected;
    
    if (bothConnected) {
        optionsDiv.style.display = 'block';
    }
}

async function startTransfer(mode) {
    const confirmCheckbox = document.getElementById('confirm-destructive');
    const dryRunMode = document.getElementById('dry-run-mode').checked;
    const truncateFirst = document.getElementById('truncate-first').checked;
    const dropDatabaseFirst = document.getElementById('drop-database-first')?.checked === true;
    
    // NUCLEAR WARNING - If truncate is enabled, show the intern-guard modal
    if (!dryRunMode && truncateFirst) {
        showNuclearWarning(mode);
        return; // Stop here and wait for modal confirmation
    }
    
    // DROP DATABASE confirmation - Schema+Data will destroy and recreate destination DB
    if (!dryRunMode && mode === 'both' && dropDatabaseFirst) {
        if (!confirm('⚠️ This will DROP and RECREATE the entire destination database. All existing data will be PERMANENTLY DELETED. Continue?')) {
            return;
        }
    }
    
    if (!dryRunMode && !confirmCheckbox.checked) {
        showAlert('warning', '⚠️ Please confirm that you understand this may modify the destination database, or enable Dry Run mode to preview first');
        return;
    }
    
    // Proceed with normal transfer
    executeTransfer(mode, { truncateFirst: false, useStreaming: document.getElementById('use-streaming').checked });
}

// Global variable to store pending transfer mode
let pendingNuclearTransfer = null;

function showNuclearWarning(mode) {
    pendingNuclearTransfer = mode;
    const destDb = document.getElementById('dest-database').value;
    document.getElementById('nuke-db-name').textContent = destDb;
    document.getElementById('nuke-confirmation').value = '';
    document.getElementById('nuclear-modal').style.display = 'flex';
}

function cancelNuclearOption() {
    document.getElementById('nuclear-modal').style.display = 'none';
    pendingNuclearTransfer = null;
    showAlert('success', '✅ Crisis averted! Your database is safe... for now.');
}

async function confirmNuclearOption() {
    const destDb = document.getElementById('dest-database').value;
    const userInput = document.getElementById('nuke-confirmation').value;
    
    if (userInput !== destDb) {
        showAlert('danger', `❌ Database name doesn't match. You typed "${userInput}" but need "${destDb}". Try again.`);
        return;
    }
    
    // Close modal
    document.getElementById('nuclear-modal').style.display = 'none';
    
    // Show backup creation
    showLoading('Creating Safety Backup...', 'Creating backup before truncate operation...');
    
    try {
        // Create backup first
        const destConfig = getDbConfig('dest');
        const backupResponse = await fetch(`${API_BASE}/backup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...destConfig, description: 'Pre-truncate safety backup' })
        });
        
        const backupData = await backupResponse.json();
        hideLoading();
        
        if (!backupData.success) {
            showAlert('danger', `<strong>Backup Failed!</strong><br>${backupData.error}<br><br>Nuclear option ABORTED for your safety.`);
            return;
        }
        
        showAlert('success', `<strong>Backup Created</strong><br>File: ${backupData.backup.fileName}<br>Size: ${backupData.backup.size}<br><br>Proceeding with truncate...`);
        
        // Now proceed with the nuclear option
        const useStreaming = document.getElementById('use-streaming').checked;
        await executeTransfer(pendingNuclearTransfer, { truncateFirst: true, useStreaming, iHaveALawyer: true });
        
    } catch (error) {
        hideLoading();
        showAlert('danger', `<strong>Pre-backup Failed</strong><br>${error.message}<br><br>Nuclear option ABORTED.`);
    }
    
    pendingNuclearTransfer = null;
}

async function executeTransfer(mode, options = {}) {
    const dryRunMode = document.getElementById('dry-run-mode').checked;
    const useStreaming = options.useStreaming || false;
    const truncateFirst = options.truncateFirst || false;
    const resultsDiv = document.getElementById('results');
    resultsDiv.innerHTML = '';

    if (dryRunMode) {
        showLoading('Analyzing Transfer...', `Running dry-run for ${mode} transfer... No changes will be made.`);
    } else {
        showLoading(`Transferring ${mode.toUpperCase()}...`, 'This may take several minutes. Do not close this window.');
    }

    try {
        const source = getConnectionData('source');
        const destination = getConnectionData('dest');
        const transferOptions = { truncateFirst, stopOnError: false, iHaveALawyer: options.iHaveALawyer || false };
        let results = [];

        if (mode === 'both' && !dryRunMode) {
            const dropDatabaseFirst = document.getElementById('drop-database-first')?.checked === true;
            const response = await fetch(`${API_BASE}/transfer/full`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ source, destination, options: { dropDatabaseFirst } })
            });
            const result = await parseJsonResponse(response);
            if (!result.success && result.error) {
                showAlert('danger', `<strong>Transfer Failed</strong><br>${escapeHtml(result.error)}`);
                return;
            }
            results.push({ type: 'full', result });
        } else if (mode === 'schema' || mode === 'both') {
            const endpoint = dryRunMode ? '/transfer/schema/dry-run' : '/transfer/schema';
            const response = await fetch(`${API_BASE}${endpoint}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ source, destination, options: transferOptions })
            });
            const result = await parseJsonResponse(response);
            if (!result.success && result.error) {
                showAlert('danger', `<strong>Schema transfer failed</strong><br>${escapeHtml(result.error)}`);
                return;
            }
            results.push({ type: 'schema', result });
        }

        if ((mode === 'data' || mode === 'both') && (mode !== 'both' || dryRunMode)) {
            let endpoint;
            if (dryRunMode) endpoint = '/transfer/data/dry-run';
            else if (useStreaming) endpoint = '/transfer/data-streaming';
            else endpoint = '/transfer/data';
            const body = dryRunMode
                ? JSON.stringify({ source, destination })
                : JSON.stringify({ source, destination, options: transferOptions });
            const response = await fetch(`${API_BASE}${endpoint}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body
            });
            const result = await parseJsonResponse(response);
            if (!result.success && result.error) {
                showAlert('danger', `<strong>Data transfer failed</strong><br>${escapeHtml(result.error)}`);
                return;
            }
            results.push({ type: 'data', result });
        }

        if (dryRunMode) {
            displayDryRunResults(results);
        } else {
            displayTransferResults(results);
        }
    } catch (error) {
        const msg = error && (error.message || String(error));
        showAlert('danger', `<strong>Transfer Failed</strong><br>${escapeHtml(msg || 'Network or unexpected error')}`);
    } finally {
        hideLoading();
    }
}

function displayTransferResults(results) {
    const resultsDiv = document.getElementById('results');
    let html = '<div class="comparison-results">';
    html += '<h4>✅ Transfer Complete</h4>';
    
    results.forEach(({ type, result }) => {
        if (result.success) {
            const label = type === 'full' ? 'FULL (schema + data)' : type.toUpperCase();
            html += `<div class="alert alert-success">✅ ${label} transfer completed</div>`;
            if (result.errors) {
                html += '<div class="alert alert-warning" style="margin: 15px 0;">';
                html += '<strong>⚠️ Errors during restore (transfer continued):</strong><br>';
                html += '<pre style="margin: 10px 0 0; font-size: 0.85em; white-space: pre-wrap; max-height: 300px; overflow-y: auto;">' + (result.errors || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</pre>';
                html += '</div>';
            }
            // Show orphaned type errors if present
            if (type === 'schema' && result.orphanedTypes && result.orphanedTypes.length > 0) {
                html += '<div class="alert alert-warning" style="margin: 15px 0;">';
                html += '<strong>⚠️ Orphaned Custom Types Detected:</strong><br>';
                html += 'The following custom types are referenced in table columns but were not found in the extracted user-defined types:<br>';
                html += '<ul style="margin-top: 8px;">';
                result.orphanedTypes.forEach(t => {
                    html += `<li><code>${t}</code> <button class="btn btn-sm btn-warning create-type-btn" data-type="${t}" style="margin-left:8px;">Create Type</button></li>`;
                });
                html += '</ul>';
                html += '<div style="margin-top:8px; color:#856404;">Creating missing types may affect data access and compatibility. Please review the type definition and confirm before proceeding.</div>';
                html += '</div>';
                html += `<div id="create-type-modal" class="modal" style="display:none; position:fixed; z-index:9999; left:0; top:0; width:100%; height:100%; overflow:auto; background-color:rgba(0,0,0,0.4);">
                    <div class="modal-content" style="background:#fff; margin:10% auto; padding:20px; border:1px solid #888; width:400px; border-radius:8px;">
                        <span class="close" id="close-create-type-modal" style="float:right; font-size:24px; cursor:pointer;">&times;</span>
                        <h4 style="color:#856404;">⚠️ Create Missing Type</h4>
                        <div id="create-type-modal-body"></div>
                        <div style="margin-top:16px;">
                            <button class="btn btn-danger" id="confirm-create-type-btn">Create Type</button>
                            <button class="btn btn-secondary" id="cancel-create-type-btn" style="margin-left:8px;">Cancel</button>
                        </div>
                    </div>
                </div>`;
                setTimeout(() => {
                    document.querySelectorAll('.create-type-btn').forEach(btn => {
                        btn.addEventListener('click', function() {
                            const typeName = this.getAttribute('data-type');
                            showCreateTypeModal(typeName);
                        });
                    });
                }, 0);
            }
            // ...existing code...
            if (result.log && result.log.length > 0) {
                html += '<div style="background: #f8f9fa; border: 1px solid #dee2e6; border-radius: 6px; padding: 15px; margin: 15px 0;">';
                html += '<h5 style="margin-bottom: 10px;">📋 Operation Log:</h5>';
                html += '<div style="font-family: monospace; font-size: 0.9em; max-height: 400px; overflow-y: auto;">';
                result.log.forEach(logEntry => {
                    const color = logEntry.includes('✓') ? '#28a745' : 
                                logEntry.includes('✗') ? '#dc3545' : 
                                logEntry.includes('⊘') ? '#ffc107' :
                                logEntry.includes('Phase') ? '#007bff' : '#6c757d';
                    html += `<div style="color: ${color}; padding: 3px 0;">${logEntry}</div>`;
                });
                html += '</div></div>';
            }
            if (result.results && result.results.length > 0) {
                html += '<div class="table-results">';
                html += `<h5>${type === 'schema' ? 'Tables Created' : 'Data Transfer Results'}:</h5>`;
                html += '<table style="width: 100%; border-collapse: collapse; margin-top: 10px;">';
                html += '<thead><tr style="background: #f8f9fa;"><th style="padding: 10px; text-align: left; border: 1px solid #dee2e6;">Table</th><th style="padding: 10px; text-align: left; border: 1px solid #dee2e6;">Status</th><th style="padding: 10px; text-align: left; border: 1px solid #dee2e6;">Details</th></tr></thead>';
                html += '<tbody>';
                result.results.forEach(r => {
                    const status = r.success ? '✅ Success' : '❌ Failed';
                    const details = r.success 
                        ? (r.rowsCopied !== undefined ? `${r.rowsCopied} rows copied` + (r.method ? ` (${r.method})` : '') : 'Created')
                        : r.error;
                    html += `<tr><td style="padding: 10px; border: 1px solid #dee2e6;">${r.table}</td><td style="padding: 10px; border: 1px solid #dee2e6;">${status}</td><td style="padding: 10px; border: 1px solid #dee2e6;">${details}</td></tr>`;
                });
                html += '</tbody></table>';
                html += '</div>';
            }
        } else {
            html += `<div class="alert alert-danger">❌ ${type.toUpperCase()} transfer failed: ${result.error}</div>`;
        }
    });
    
    html += '</div>';
    resultsDiv.innerHTML = html;
}

function displayDryRunResults(results) {
    const resultsDiv = document.getElementById('results');
    let html = '<div class="comparison-results">';
    html += '<h4>🔍 Dry Run Results - Preview of Changes</h4>';
    html += '<div class="alert alert-info">✅ This is a preview only. No changes have been made to the destination database.</div>';
    
    results.forEach(({ type, result }) => {
        if (result.success) {
            if (type === 'schema' && result.plan) {
                html += '<div style="margin: 20px 0;">';
                html += '<h5>📋 Schema Changes Plan:</h5>';
                
                // Summary
                html += '<div style="background: #e7f3ff; border-left: 4px solid #2196F3; padding: 15px; margin: 15px 0;">';
                html += '<strong>Summary:</strong><br>';
                html += `• Extensions to create: ${result.summary.extensionsToCreate}<br>`;
                html += `• Custom types to create: ${result.summary.typesToCreate}<br>`;
                html += `• Sequences to create: ${result.summary.sequencesToCreate}<br>`;
                html += `• Tables to create: ${result.summary.tablesToCreate}<br>`;
                html += `• Warnings: ${result.summary.totalWarnings}`;
                if (result.summary.columnDiffCount > 0) {
                    html += `<br>• <strong style="color: #dc3545;">Tables with column differences: ${result.summary.columnDiffCount}</strong>`;
                }
                html += '</div>';
                
                // Details
                if (result.plan.customTypes.filter(t => t.action === 'CREATE').length > 0) {
                    html += '<h6>Custom Types to Create:</h6><ul>';
                    result.plan.customTypes.filter(t => t.action === 'CREATE').forEach(t => {
                        html += `<li><code>${t.name}</code> - ENUM: [${t.values.join(', ')}]</li>`;
                    });
                    html += '</ul>';
                }
                
                if (result.plan.tables.filter(t => t.action === 'CREATE').length > 0) {
                    html += '<h6>Tables to Create:</h6><ul>';
                    result.plan.tables.filter(t => t.action === 'CREATE').forEach(t => {
                        html += `<li><code>${t.name}</code> - ${t.columns} columns</li>`;
                    });
                    html += '</ul>';
                }
                
                if (result.plan.warnings.length > 0) {
                    html += '<h6>⚠️ Warnings:</h6><ul style="color: #856404;">';
                    result.plan.warnings.forEach(w => {
                        html += `<li>${w}</li>`;
                    });
                    html += '</ul>';
                }

                // Column comparison for existing tables (from schema comparison)
                if (result.comparison?.columnDiffs && Object.keys(result.comparison.columnDiffs).length > 0) {
                    html += '<h6 style="margin-top: 15px; color: #dc3545;">📋 Column Differences (must fix before data transfer):</h6>';
                    for (const [tableName, diffs] of Object.entries(result.comparison.columnDiffs)) {
                        html += '<div style="margin: 10px 0; border: 1px solid #dee2e6; border-radius: 6px; overflow: hidden;">';
                        html += `<div style="background: #f8f9fa; padding: 8px 12px; font-weight: bold;">${tableName}</div>`;
                        html += '<table style="width: 100%; border-collapse: collapse; font-size: 0.85em;">';
                        html += '<thead><tr style="background: #e9ecef;"><th style="padding: 6px 10px; text-align: left; border: 1px solid #dee2e6;">Column</th><th style="padding: 6px 10px; text-align: left; border: 1px solid #dee2e6;">Source</th><th style="padding: 6px 10px; text-align: left; border: 1px solid #dee2e6;">Destination</th><th style="padding: 6px 10px; text-align: left; border: 1px solid #dee2e6;">Status</th></tr></thead><tbody>';
                        const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                        diffs.missingInDest.forEach(c => {
                            html += `<tr style="background: #fff3cd;"><td style="padding: 6px 10px; border: 1px solid #dee2e6;"><code>${esc(c.name)}</code></td><td style="padding: 6px 10px; border: 1px solid #dee2e6;">${esc(c.type)}</td><td style="padding: 6px 10px; border: 1px solid #dee2e6;">—</td><td style="padding: 6px 10px; border: 1px solid #dee2e6;"><span style="color: #856404;">Missing in dest</span></td></tr>`;
                        });
                        diffs.missingInSource.forEach(c => {
                            html += `<tr style="background: #fff8e6;"><td style="padding: 6px 10px; border: 1px solid #dee2e6;"><code>${esc(c.name)}</code></td><td style="padding: 6px 10px; border: 1px solid #dee2e6;">—</td><td style="padding: 6px 10px; border: 1px solid #dee2e6;">${esc(c.type)}</td><td style="padding: 6px 10px; border: 1px solid #dee2e6;"><span style="color: #856404;">Extra in dest</span></td></tr>`;
                        });
                        diffs.typeMismatches.forEach(c => {
                            html += `<tr style="background: #f8d7da;"><td style="padding: 6px 10px; border: 1px solid #dee2e6;"><code>${esc(c.name)}</code></td><td style="padding: 6px 10px; border: 1px solid #dee2e6;">${esc(c.sourceType)}</td><td style="padding: 6px 10px; border: 1px solid #dee2e6;">${esc(c.destType)}</td><td style="padding: 6px 10px; border: 1px solid #dee2e6;"><span style="color: #dc3545;">Type mismatch</span></td></tr>`;
                        });
                        html += '</tbody></table></div>';
                    }
                    html += '<div class="alert alert-warning" style="margin-top: 15px;">';
                    html += '<strong>⚠️ Schema sync required:</strong> Use <strong>Transfer Schema + Data</strong> (not Truncate + Data) to fix column differences. pg_dump will recreate tables to match source.';
                    html += '</div>';
                }
                
                html += '</div>';
            }
            
            if (type === 'data' && result.plan) {
                html += '<div style="margin: 20px 0;">';
                html += '<h5>📦 Data Transfer Plan:</h5>';
                
                // Summary
                html += '<div style="background: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 15px 0;">';
                html += '<strong>Summary:</strong><br>';
                html += `• Tables to copy: ${result.summary.tablesToCopy}<br>`;
                html += `• Total rows: ${result.summary.totalRows.toLocaleString()}<br>`;
                html += `• Estimated time: ${result.summary.estimatedTime}<br>`;
                html += `• Streaming tables (100K+ rows): ${result.summary.streamingTables}`;
                html += '</div>';
                
                // Table details
                html += '<table style="width: 100%; border-collapse: collapse; margin-top: 10px;">';
                html += '<thead><tr style="background: #f8f9fa;"><th style="padding: 10px; text-align: left; border: 1px solid #dee2e6;">Table</th><th style="padding: 10px; text-align: left; border: 1px solid #dee2e6;">Source Rows</th><th style="padding: 10px; text-align: left; border: 1px solid #dee2e6;">Dest Rows</th><th style="padding: 10px; text-align: left; border: 1px solid #dee2e6;">Method</th></tr></thead>';
                html += '<tbody>';
                
                result.plan.tables.forEach(t => {
                    const methodBadge = t.method === 'STREAM' 
                        ? '<span style="background: #28a745; color: white; padding: 2px 8px; border-radius: 3px; font-size: 0.85em;">STREAM ⚡</span>'
                        : '<span style="background: #6c757d; color: white; padding: 2px 8px; border-radius: 3px; font-size: 0.85em;">BATCH</span>';
                    html += `<tr>
                        <td style="padding: 10px; border: 1px solid #dee2e6;"><code>${t.name}</code></td>
                        <td style="padding: 10px; border: 1px solid #dee2e6;">${t.sourceRows.toLocaleString()}</td>
                        <td style="padding: 10px; border: 1px solid #dee2e6;">${t.destRows.toLocaleString()}</td>
                        <td style="padding: 10px; border: 1px solid #dee2e6;">${methodBadge}</td>
                    </tr>`;
                });
                
                html += '</tbody></table>';
                
                if (result.plan.warnings.length > 0) {
                    html += '<h6 style="margin-top: 15px;">⚠️ Warnings:</h6><ul style="color: #856404;">';
                    result.plan.warnings.forEach(w => {
                        html += `<li>${w}</li>`;
                    });
                    html += '</ul>';
                }
                
                html += '</div>';
            }
        } else {
            html += `<div class="alert alert-danger">❌ Dry run failed: ${result.error}</div>`;
        }
    });
    
    html += '<div class="alert alert-success" style="margin-top: 20px;">';
    html += '✅ Review the plan above. If everything looks good, uncheck "Dry Run Mode" and run the transfer again to execute.';
    html += '</div>';
    
    html += '</div>';
    resultsDiv.innerHTML = html;
}


function showAlert(type, message) {
    const modal = document.getElementById('toast-modal');
    const content = document.getElementById('toast-content');
    
    // Color scheme based on type
    const colors = {
        success: { bg: '#d4edda', border: '#28a745', icon: '✅' },
        danger: { bg: '#f8d7da', border: '#dc3545', icon: '❌' },
        warning: { bg: '#fff3cd', border: '#ffc107', icon: '⚠️' },
        info: { bg: '#d1ecf1', border: '#17a2b8', icon: 'ℹ️' }
    };
    
    const style = colors[type] || colors.info;
    
    content.innerHTML = `
        <div style="border-left: 4px solid ${style.border}; background: ${style.bg}; padding: 15px; border-radius: 4px;">
            <div style="font-size: 1.2em; margin-bottom: 5px;">${style.icon}</div>
            <div style="color: #333; line-height: 1.5;">${message}</div>
        </div>
    `;
    
    modal.style.display = 'block';
    
    // Auto-close after 5 seconds for success/info, 8 seconds for warnings/errors
    const timeout = (type === 'success' || type === 'info') ? 5000 : 8000;
    setTimeout(() => {
        closeToast();
    }, timeout);
}

function closeToast() {
    document.getElementById('toast-modal').style.display = 'none';
}

function showLoading(text, subtext = '') {
    const overlay = document.getElementById('loading-overlay');
    document.getElementById('loading-text').textContent = text;
    document.getElementById('loading-subtext').textContent = subtext;
    overlay.style.display = 'flex';
}

function hideLoading() {
    document.getElementById('loading-overlay').style.display = 'none';
}
// BACKUP AND RESTORE FUNCTIONS
async function createBackup(dbType) {
    const config = getDbConfig(dbType);
    
    if (!validateConfig(config)) {
        showAlert('danger', '<strong>Connection Required</strong><br>Please fill in all database connection fields before creating a backup.');
        return;
    }

    const description = prompt('Enter a description for this backup (optional):');
    
    showLoading('Creating Backup...', `Backing up ${escapeHtml(config.database)}... This may take several minutes for large databases.`);
    try {
        const response = await fetch(`${API_BASE}/backup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...config, description })
        });
        const data = await parseJsonResponse(response);
        if (data.success) {
            showAlert('success', `<strong>Backup Created Successfully!</strong><br>
                File: <code>${escapeHtml(data.backup.fileName)}</code><br>
                Size: ${escapeHtml(data.backup.size)}<br>
                <button class="btn btn-secondary" onclick="showBackupsList()" style="margin-top: 10px; padding: 8px 16px;">View All Backups</button>`);
        } else {
            showAlert('danger', `<strong>Backup Failed</strong><br>${escapeHtml(data.error || 'Unknown error')}`);
        }
    } catch (error) {
        showAlert('danger', `<strong>Backup Error</strong><br>${escapeHtml(error && error.message ? error.message : String(error))}`);
    } finally {
        hideLoading();
    }
}

async function showBackupsList() {
    showLoading('Loading Backups...', 'Fetching backup files...');
    try {
        const response = await fetch(`${API_BASE}/backups`);
        const data = await parseJsonResponse(response);
        if (data.success) {
            displayBackupsList(data.backups);
        } else {
            showAlert('danger', `<strong>Failed to Load Backups</strong><br>${escapeHtml(data.error || 'Unknown error')}`);
        }
    } catch (error) {
        showAlert('danger', `<strong>Error Loading Backups</strong><br>${escapeHtml(error && error.message ? error.message : String(error))}`);
    } finally {
        hideLoading();
    }
}

function displayBackupsList(backups) {
    const modal = document.getElementById('backups-modal');
    const list = document.getElementById('backups-list');
    
    if (backups.length === 0) {
        list.innerHTML = '<div class="alert alert-info">No backups found. Create your first backup to ensure safety!</div>';
    } else {
        let html = '<table style="width: 100%; border-collapse: collapse;">';
        html += '<thead><tr style="background: #f8f9fa; border-bottom: 2px solid #dee2e6;">';
        html += '<th style="padding: 12px; text-align: left;">File Name</th>';
        html += '<th style="padding: 12px; text-align: left;">Database</th>';
        html += '<th style="padding: 12px; text-align: left;">Size</th>';
        html += '<th style="padding: 12px; text-align: left;">Created</th>';
        html += '<th style="padding: 12px; text-align: left;">Actions</th>';
        html += '</tr></thead><tbody>';
        
        backups.forEach(backup => {
            const date = new Date(backup.created).toLocaleString();
            html += `<tr style="border-bottom: 1px solid #dee2e6;">`;
            html += `<td style="padding: 12px;"><code>${escapeHtml(backup.fileName)}</code></td>`;
            html += `<td style="padding: 12px;">${escapeHtml(backup.database)}</td>`;
            html += `<td style="padding: 12px;">${escapeHtml(backup.size)}</td>`;
            html += `<td style="padding: 12px;">${date}</td>`;
            html += `<td style="padding: 12px;">
                <button class="btn btn-primary" style="padding: 6px 12px; font-size: 0.85em;" onclick='restoreBackup(${JSON.stringify(backup.filePath)})'>Restore</button>
                <button class="btn btn-danger" style="padding: 6px 12px; font-size: 0.85em;" onclick='deleteBackup("${backup.fileName}")'>Delete</button>
            </td>`;
            html += `</tr>`;
        });
        
        html += '</tbody></table>';
        list.innerHTML = html;
    }
    
    modal.style.display = 'block';
}

function closeBackupsModal() {
    document.getElementById('backups-modal').style.display = 'none';
}

async function restoreBackup(backupFilePath) {
    if (!confirm('⚠️ WARNING: This will restore the backup to the DESTINATION database.\n\nThis will OVERWRITE the current data!\n\nAre you absolutely sure?')) {
        return;
    }

    const config = getDbConfig('dest');
    
    if (!validateConfig(config)) {
        showAlert('danger', '❌ Please configure destination database connection first');
        return;
    }

    showLoading('Restoring Backup...', 'This may take several minutes. Do not close this window.');
    
    try {
        const response = await fetch(`${API_BASE}/restore`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...config, backupFilePath })
        });
        
        const data = await parseJsonResponse(response);
        if (data.success) {
            showAlert('success', '<strong>Backup Restored Successfully!</strong><br>Your database has been restored to the backup state.');
            closeBackupsModal();
        } else {
            showAlert('danger', `<strong>Restore Failed</strong><br>${escapeHtml(data.error || 'Unknown error')}`);
        }
    } catch (error) {
        showAlert('danger', `<strong>Restore Error</strong><br>${escapeHtml(error && error.message ? error.message : String(error))}`);
    } finally {
        hideLoading();
    }
}

async function deleteBackup(fileName) {
    if (!confirm(`Are you sure you want to delete backup: ${fileName}?`)) {
        return;
    }

    showLoading('Deleting Backup...', fileName);

    try {
        const response = await fetch(`${API_BASE}/backups/${encodeURIComponent(fileName)}`, {
            method: 'DELETE'
        });
        const data = await parseJsonResponse(response);
        if (data.success) {
            showAlert('success', '<strong>Backup Deleted</strong><br>The backup file has been removed.');
            showBackupsList();
        } else {
            showAlert('danger', `<strong>Delete Failed</strong><br>${escapeHtml(data.error || 'Unknown error')}`);
        }
    } catch (error) {
        showAlert('danger', `<strong>Delete Error</strong><br>${escapeHtml(error && error.message ? error.message : String(error))}`);
    } finally {
        hideLoading();
    }
}

function validateConfig(config) {
    return config.host && config.port && config.database && config.user && config.password;
}