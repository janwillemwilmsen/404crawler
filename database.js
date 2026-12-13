const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

// The database and its -wal/-shm files live in data/, so one folder can be persisted.
// DB_PATH overrides the location.
const dbPath = path.resolve(process.env.DB_PATH || path.join(__dirname, 'data', 'crawler.db'));
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

// One-time move of a database from its old location in the project root.
// The main file goes first: if another process still has it open, nothing is moved.
const oldPath = path.join(__dirname, 'crawler.db');
if (!process.env.DB_PATH && !fs.existsSync(dbPath) && fs.existsSync(oldPath)) {
    try {
        fs.renameSync(oldPath, dbPath);
    } catch (e) {
        throw new Error(`Could not move ${oldPath} to ${dbPath}. Is the old server still running? (${e.message})`);
    }
    for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(oldPath + suffix)) fs.renameSync(oldPath + suffix, dbPath + suffix);
    }
    console.log(`Moved the database to ${dbPath}`);
}

const db = new Database(dbPath);

// Enable WAL mode for better performance
db.pragma('journal_mode = WAL');

// Initialize tables
const init = () => {
    db.exec(`
        CREATE TABLE IF NOT EXISTS crawls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            root_url TEXT NOT NULL,
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
            status TEXT DEFAULT 'pending'
        );

        CREATE TABLE IF NOT EXISTS resources (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            crawl_id INTEGER,
            url TEXT NOT NULL,
            type TEXT,
            status_code INTEGER,
            source_page_url TEXT,
            FOREIGN KEY(crawl_id) REFERENCES crawls(id)
        );

        CREATE TABLE IF NOT EXISTS logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            crawl_id INTEGER,
            message TEXT,
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(crawl_id) REFERENCES crawls(id)
        );

        CREATE TABLE IF NOT EXISTS scripts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE COLLATE NOCASE,
            content TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_resources_crawl ON resources(crawl_id);
        CREATE INDEX IF NOT EXISTS idx_logs_crawl ON logs(crawl_id);
    `);

    // Crawls that were still running when the server stopped (e.g. a redeploy) can never finish
    db.prepare("UPDATE crawls SET status = 'failed' WHERE status = 'pending'").run();
};

module.exports = {
    db,
    init
};
