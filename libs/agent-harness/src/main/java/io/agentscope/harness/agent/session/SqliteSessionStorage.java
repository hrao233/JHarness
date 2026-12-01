/*
 * Copyright 2024-2026 the original author or authors.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
package io.agentscope.harness.agent.session;

import io.agentscope.core.session.AtomicSessionStorage;
import io.agentscope.core.session.SessionLogException;
import java.io.IOException;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.sqlite.SQLiteConfig;
import org.sqlite.SQLiteErrorCode;

/** Windows local journal storage, using atomic SQL writes and synchronous rollback journals. */
final class SqliteSessionStorage implements AtomicSessionStorage {
    private static final int BUSY_TIMEOUT_MS = 60_000;
    private static final int READ_ALL_BATCH_SIZE = 500;
    private static final Set<Path> INITIALIZED_DATABASES = ConcurrentHashMap.newKeySet();
    private static final ConcurrentHashMap<Path, Object> INIT_LOCKS = new ConcurrentHashMap<>();
    private final Path database;

    SqliteSessionStorage(Path root) {
        this.database = root.resolve("journal.sqlite3").toAbsolutePath().normalize();
    }

    private Connection connect(boolean write) throws SQLException, IOException {
        for (String suffix : List.of("", "-journal", "-wal", "-shm")) {
            if (Files.isSymbolicLink(database.resolveSibling(database.getFileName() + suffix)))
                throw new SessionLogException("Journal symlink paths are not supported");
        }
        var config = new SQLiteConfig();
        config.setBusyTimeout(BUSY_TIMEOUT_MS);
        if (!write) {
            return DriverManager.getConnection("jdbc:sqlite:" + database, config.toProperties());
        }
        boolean ensureSchema = !INITIALIZED_DATABASES.contains(database) || !Files.exists(database);
        if (ensureSchema) {
            initializeDatabase();
        }
        config.setSynchronous(SQLiteConfig.SynchronousMode.FULL);
        return DriverManager.getConnection("jdbc:sqlite:" + database, config.toProperties());
    }

    private void initializeDatabase() throws SQLException, IOException {
        if (INIT_LOCKS.size() > 1024) INIT_LOCKS.clear();
        Object lock = INIT_LOCKS.computeIfAbsent(database, ignored -> new Object());
        synchronized (lock) {
            if (INITIALIZED_DATABASES.contains(database) && Files.exists(database)) return;
            INITIALIZED_DATABASES.remove(database);
            Files.createDirectories(database.getParent());
            // The JDBC driver probes a missing database with createNewFile/delete. Reserve the
            // empty file atomically first so concurrent initial opens cannot delete another's file.
            try {
                Files.createFile(database);
            } catch (FileAlreadyExistsException alreadyCreated) {
                // Another writer owns initialization; SQLite serializes its schema transaction.
            }
            var config = new SQLiteConfig();
            config.setBusyTimeout(BUSY_TIMEOUT_MS);
            config.setSynchronous(SQLiteConfig.SynchronousMode.FULL);
            long deadline = System.nanoTime() + BUSY_TIMEOUT_MS * 1_000_000L;
            for (int attempt = 0; ; attempt++) {
                try (var connection =
                                DriverManager.getConnection(
                                        "jdbc:sqlite:" + database, config.toProperties());
                        var statement = connection.createStatement()) {
                    // Only switch journal_mode or run DDL when needed so concurrent JVMs opening an
                    // already-initialized database do not take exclusive pragma/DDL locks.
                    String mode = "";
                    try (var result = statement.executeQuery("PRAGMA journal_mode")) {
                        if (result.next() && result.getString(1) != null)
                            mode = result.getString(1);
                    }
                    if (!"delete".equalsIgnoreCase(mode)) {
                        statement.execute("PRAGMA journal_mode=DELETE");
                    }
                    boolean tableExists;
                    try (var result =
                            statement.executeQuery(
                                    "SELECT 1 FROM sqlite_master WHERE type='table' AND"
                                            + " name='session_objects'")) {
                        tableExists = result.next();
                    }
                    if (!tableExists) {
                        statement.executeUpdate(
                                "CREATE TABLE IF NOT EXISTS session_objects (path TEXT PRIMARY KEY,"
                                        + " version INTEGER NOT NULL CHECK(version > 0), payload"
                                        + " BLOB NOT NULL)");
                    }
                    if (INITIALIZED_DATABASES.size() > 1024) INITIALIZED_DATABASES.clear();
                    INITIALIZED_DATABASES.add(database);
                    return;
                } catch (SQLException error) {
                    if (!isRetryableBusy(error) || System.nanoTime() >= deadline) throw error;
                    try {
                        Thread.sleep(Math.min(100L, 10L * (attempt + 1)));
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        throw error;
                    }
                }
            }
        }
    }

    private static boolean isRetryableBusy(SQLException error) {
        int code = error.getErrorCode() & 0xFF;
        if (code == SQLiteErrorCode.SQLITE_BUSY.code
                || code == SQLiteErrorCode.SQLITE_LOCKED.code) {
            return true;
        }
        String message = error.getMessage();
        return message != null
                && (message.contains("SQLITE_BUSY") || message.contains("database is locked"));
    }

    private static boolean isUninitializedTable(SQLException error) {
        String message = error.getMessage();
        return message != null && message.contains("no such table: session_objects");
    }

    @Override
    public Value read(String path) {
        if (!Files.exists(database)) return null;
        try (var connection = connect(false);
                var statement =
                        connection.prepareStatement(
                                "SELECT version, payload FROM session_objects WHERE path = ?")) {
            statement.setString(1, path);
            try (var result = statement.executeQuery()) {
                return result.next() ? new Value(result.getLong(1), result.getBytes(2)) : null;
            }
        } catch (SQLException error) {
            if (isUninitializedTable(error)) return null;
            throw new SessionLogException("Journal read failed: " + database, error);
        } catch (IOException error) {
            throw new SessionLogException("Journal read failed: " + database, error);
        }
    }

    @Override
    public Map<String, Value> readAll(Collection<String> paths) {
        if (paths.isEmpty() || !Files.exists(database)) return Map.of();
        // One connection and batched IN queries: replay walks hundreds of segments, and per-row
        // statements/locks dominate that traversal on Windows.
        var list = paths instanceof List<String> existing ? existing : new ArrayList<>(paths);
        try (var connection = connect(false)) {
            var batch = new HashMap<String, Value>(list.size());
            for (int start = 0; start < list.size(); start += READ_ALL_BATCH_SIZE) {
                int end = Math.min(start + READ_ALL_BATCH_SIZE, list.size());
                var placeholders = new StringBuilder(2 * (end - start));
                for (int i = start; i < end; i++) {
                    if (i > start) placeholders.append(',');
                    placeholders.append('?');
                }
                try (var statement =
                        connection.prepareStatement(
                                "SELECT path, version, payload FROM session_objects WHERE path IN ("
                                        + placeholders
                                        + ")")) {
                    for (int i = start; i < end; i++) {
                        statement.setString(i - start + 1, list.get(i));
                    }
                    try (var result = statement.executeQuery()) {
                        while (result.next())
                            batch.put(
                                    result.getString(1),
                                    new Value(result.getLong(2), result.getBytes(3)));
                    }
                }
            }
            return Map.copyOf(batch);
        } catch (SQLException error) {
            if (isUninitializedTable(error)) return Map.of();
            throw new SessionLogException("Journal batch read failed: " + database, error);
        } catch (IOException error) {
            throw new SessionLogException("Journal batch read failed: " + database, error);
        }
    }

    @Override
    public List<String> listPaths(String prefix) {
        if (!Files.exists(database)) return List.of();
        try (var connection = connect(false);
                var statement =
                        connection.prepareStatement(
                                "SELECT path FROM session_objects WHERE substr(path, 1, length(?))"
                                        + " = ? ORDER BY path")) {
            statement.setString(1, prefix);
            statement.setString(2, prefix);
            try (var result = statement.executeQuery()) {
                var paths = new ArrayList<String>();
                while (result.next()) paths.add(result.getString(1));
                return List.copyOf(paths);
            }
        } catch (SQLException error) {
            if (isUninitializedTable(error)) return List.of();
            throw new SessionLogException("Journal discovery failed: " + database, error);
        } catch (IOException error) {
            throw new SessionLogException("Journal discovery failed: " + database, error);
        }
    }

    @Override
    public boolean compareAndSet(String path, long expected, byte[] bytes) {
        if (expected < 0 || expected == Long.MAX_VALUE)
            throw new IllegalArgumentException("Invalid journal object version");
        // One SQL statement is the entire transaction: readers never see a partial write, and
        // SQLite serializes competing writers across connections and processes.
        String sql =
                expected == 0
                        ? "INSERT INTO session_objects(path, version, payload) VALUES (?, 1, ?)"
                                + " ON CONFLICT(path) DO NOTHING"
                        : "UPDATE session_objects SET version = version + 1, payload = ?"
                                + " WHERE path = ? AND version = ?";
        for (int attempt = 0; attempt < 2; attempt++) {
            try (var connection = connect(true);
                    var statement = connection.prepareStatement(sql)) {
                if (expected == 0) {
                    statement.setString(1, path);
                    statement.setBytes(2, bytes);
                } else {
                    statement.setBytes(1, bytes);
                    statement.setString(2, path);
                    statement.setLong(3, expected);
                }
                return statement.executeUpdate() == 1;
            } catch (SQLException error) {
                if (attempt == 0 && isUninitializedTable(error)) {
                    INITIALIZED_DATABASES.remove(database);
                    continue;
                }
                throw new SessionLogException("Journal CAS failed: " + database, error);
            } catch (IOException error) {
                throw new SessionLogException("Journal CAS failed: " + database, error);
            }
        }
        throw new SessionLogException("Journal CAS failed: " + database);
    }
}
