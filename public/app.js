const API_BASE = 'http://localhost:3000/api';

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

function updateStatusIndicator(type, status) {
    const indicator = document.getElementById(`${type}-status`);
    indicator.className = `status-indicator ${status}`;
}

async function testConnection(type) {
    const data = getConnectionData(type);
    updateStatusIndicator(type, 'testing');
    
    try {
        const response = await fetch(`${API_BASE}/test-connection`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });
        
        const result = await response.json();
        
        if (result.success) {
            updateStatusIndicator(type, 'connected');
            if (type === 'source') sourceConnected = true;
            if (type === 'dest') destConnected = true;
            
            showAlert('success', `✅ ${type === 'source' ? 'Source' : 'Destination'} connection successful!`);
            updateTransferButtons();
        } else {
            updateStatusIndicator(type, 'disconnected');
            if (type === 'source') sourceConnected = false;
            if (type === 'dest') destConnected = false;
            showAlert('danger', `❌ Connection failed: ${result.error}`);
        }
    } catch (error) {
        updateStatusIndicator(type, 'disconnected');
        showAlert('danger', `❌ Connection failed: ${error.message}`);
    }
}

async function saveConnection(type) {
    const data = getConnectionData(type);
    
    if (!data.name) {
        showAlert('warning', '⚠️ Please enter a connection name to save');
        return;
    }
    
    try {
        const response = await fetch(`${API_BASE}/connections`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });
        
        const result = await response.json();
        
        if (result.success) {
            showAlert('success', `✅ Connection "${data.name}" saved successfully`);
            await loadSavedConnections();
        } else {
            showAlert('danger', `❌ Failed to save connection: ${result.error}`);
        }
    } catch (error) {
        showAlert('danger', `❌ Failed to save connection: ${error.message}`);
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
        showAlert('warning', '⚠️ Please test both connections first');
        return;
    }
    
    const resultsDiv = document.getElementById('results');
    resultsDiv.innerHTML = '<div class="alert alert-info">🔍 Comparing database schemas...</div>';
    
    try {
        const source = getConnectionData('source');
        const destination = getConnectionData('dest');
        
        const response = await fetch(`${API_BASE}/compare-schemas`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source, destination })
        });
        
        const result = await response.json();
        
        if (result.success) {
            comparisonResult = result.comparison;
            displayComparisonResults(result);
            updateTransferButtons();
        } else {
            showAlert('danger', `❌ Comparison failed: ${result.error}`);
        }
    } catch (error) {
        showAlert('danger', `❌ Comparison failed: ${error.message}`);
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
    
    if (!confirmCheckbox.checked) {
        showAlert('warning', '⚠️ Please confirm that you understand this may modify the destination database');
        return;
    }
    
    const truncateFirst = document.getElementById('truncate-first').checked;
    
    if (truncateFirst) {
        if (!confirm('⚠️ WARNING: You are about to TRUNCATE all tables in the destination database. This will DELETE all existing data. Are you sure?')) {
            return;
        }
    }
    
    const resultsDiv = document.getElementById('results');
    resultsDiv.innerHTML = `<div class="alert alert-info">🚀 Starting ${mode} transfer...</div>`;
    
    try {
        const source = getConnectionData('source');
        const destination = getConnectionData('dest');
        const options = { truncateFirst };
        
        let results = [];
        
        if (mode === 'schema' || mode === 'both') {
            resultsDiv.innerHTML += '<div class="alert alert-info">📋 Transferring schema...</div>';
            const schemaResponse = await fetch(`${API_BASE}/transfer-schema`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ source, destination, options })
            });
            const schemaResult = await schemaResponse.json();
            results.push({ type: 'schema', result: schemaResult });
        }
        
        if (mode === 'data' || mode === 'both') {
            resultsDiv.innerHTML += '<div class="alert alert-info">📦 Transferring data...</div>';
            const dataResponse = await fetch(`${API_BASE}/transfer-data`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ source, destination, options })
            });
            const dataResult = await dataResponse.json();
            results.push({ type: 'data', result: dataResult });
        }
        
        displayTransferResults(results);
    } catch (error) {
        showAlert('danger', `❌ Transfer failed: ${error.message}`);
    }
}

function displayTransferResults(results) {
    const resultsDiv = document.getElementById('results');
    let html = '<div class="comparison-results">';
    html += '<h4>✅ Transfer Complete</h4>';
    
    results.forEach(({ type, result }) => {
        if (result.success) {
            html += `<div class="alert alert-success">✅ ${type.toUpperCase()} transfer completed successfully</div>`;
            
            if (result.results && result.results.length > 0) {
                html += '<div class="table-results">';
                html += `<h5>${type === 'schema' ? 'Tables Created' : 'Data Transfer Results'}:</h5>`;
                html += '<table>';
                html += '<thead><tr><th>Table</th><th>Status</th><th>Details</th></tr></thead>';
                html += '<tbody>';
                
                result.results.forEach(r => {
                    const status = r.success ? '✅ Success' : '❌ Failed';
                    const details = r.success 
                        ? (r.rowsCopied !== undefined ? `${r.rowsCopied} rows copied` : 'Created')
                        : r.error;
                    html += `<tr><td>${r.table}</td><td>${status}</td><td>${details}</td></tr>`;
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

function showAlert(type, message) {
    const resultsDiv = document.getElementById('results');
    const alertDiv = document.createElement('div');
    alertDiv.className = `alert alert-${type}`;
    alertDiv.innerHTML = message;
    resultsDiv.insertBefore(alertDiv, resultsDiv.firstChild);
    
    // Auto-remove after 5 seconds
    setTimeout(() => {
        alertDiv.remove();
    }, 5000);
}
