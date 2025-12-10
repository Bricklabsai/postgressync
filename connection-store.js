const fs = require('fs').promises;
const path = require('path');

class ConnectionStore {
  constructor(filePath = './saved-connections.json') {
    this.filePath = filePath;
  }

  async loadConnections() {
    try {
      const data = await fs.readFile(this.filePath, 'utf8');
      return JSON.parse(data);
    } catch (error) {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  async saveConnection(connection) {
    const connections = await this.loadConnections();
    
    // Check if connection with same name exists
    const existingIndex = connections.findIndex(c => c.name === connection.name);
    
    if (existingIndex >= 0) {
      connections[existingIndex] = { ...connection, updatedAt: new Date().toISOString() };
    } else {
      connections.push({ ...connection, createdAt: new Date().toISOString() });
    }

    await fs.writeFile(this.filePath, JSON.stringify(connections, null, 2));
    return connections;
  }

  async deleteConnection(name) {
    const connections = await this.loadConnections();
    const filtered = connections.filter(c => c.name !== name);
    await fs.writeFile(this.filePath, JSON.stringify(filtered, null, 2));
    return filtered;
  }

  async getConnection(name) {
    const connections = await this.loadConnections();
    return connections.find(c => c.name === name);
  }
}

module.exports = ConnectionStore;
