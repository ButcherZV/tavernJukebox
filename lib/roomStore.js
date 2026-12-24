export function openRoomStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      admin_id INTEGER NOT NULL REFERENCES users(id),
      admin_name TEXT NOT NULL,
      tracks TEXT NOT NULL,
      track_index INTEGER NOT NULL,
      next_track_id INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      connected INTEGER NOT NULL
    );
  `);

  const all = db.prepare('SELECT * FROM rooms');
  const save = db.prepare(`
    INSERT INTO rooms (id, name, admin_id, admin_name, tracks, track_index, next_track_id, last_active_at, connected)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, admin_id = excluded.admin_id, admin_name = excluded.admin_name,
      tracks = excluded.tracks, track_index = excluded.track_index,
      next_track_id = excluded.next_track_id, last_active_at = excluded.last_active_at,
      connected = excluded.connected
  `);
  const remove = db.prepare('DELETE FROM rooms WHERE id = ?');

  return {
    load() {
      return all.all().map((row) => ({
        id: row.id,
        name: row.name,
        adminId: row.admin_id,
        adminName: row.admin_name,
        tracks: JSON.parse(row.tracks),
        index: row.track_index,
        nextTrackId: row.next_track_id,
        lastActiveAt: row.last_active_at,
        wasConnected: Boolean(row.connected),
      }));
    },
    save(room) {
      save.run(
        room.id, room.name, room.adminId, room.adminName, JSON.stringify(room.tracks),
        room.index, room.nextTrackId, room.lastActiveAt, Number(room.members.size > 0),
      );
    },
    remove: (id) => remove.run(id),
  };
}
