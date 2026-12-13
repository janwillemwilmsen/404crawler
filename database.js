const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

// DB_PATH lets Docker put the database on a persistent volume (e.g. /data/crawler.db)
const dbPath = process.env.DB_PATH || 'crawler.db';
fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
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
    `);

    // Crawls that were still running when the server stopped (e.g. a redeploy) can never finish
    db.prepare("UPDATE crawls SET status = 'failed' WHERE status = 'pending'").run();
};

module.exports = {
    db,
    init
};
