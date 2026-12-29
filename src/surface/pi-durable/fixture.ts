export const durableSchema = `
	PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
	CREATE TABLE durable_schema(singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL);
	CREATE TABLE conversations(id INTEGER PRIMARY KEY, owner_conversation_id INTEGER, owner_task_id INTEGER, record TEXT NOT NULL);
	CREATE TABLE entries(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL);
	CREATE TABLE submissions(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, request_id TEXT, status TEXT NOT NULL, record TEXT NOT NULL);
	INSERT INTO durable_schema VALUES (1, 3);
	INSERT INTO conversations VALUES (1, NULL, NULL, '{"id":1}');`;
