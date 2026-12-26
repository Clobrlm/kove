CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, nick TEXT NOT NULL, body TEXT NOT NULL, stamp INTEGER NOT NULL);
--> statement-breakpoint
CREATE INDEX by_room ON events(room,kind,id);
--> statement-breakpoint
CREATE TABLE peers (peer TEXT PRIMARY KEY NOT NULL, actor TEXT NOT NULL, room TEXT NOT NULL, nick TEXT NOT NULL, stamp INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE signals (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, sender TEXT NOT NULL, receiver TEXT NOT NULL, body TEXT NOT NULL, stamp INTEGER NOT NULL);
--> statement-breakpoint
CREATE INDEX by_peer ON signals(room,receiver,stamp);
--> statement-breakpoint
CREATE TABLE limits (bucket TEXT PRIMARY KEY NOT NULL, stamp INTEGER NOT NULL, hits INTEGER NOT NULL);
