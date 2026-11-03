CREATE TABLE `speechPreparations` (
	`bookmarkId` text PRIMARY KEY NOT NULL,
	`userId` text NOT NULL,
	`contentVersion` text,
	`verifiedThrough` integer DEFAULT 0 NOT NULL,
	`totalCodepoints` integer,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`bookmarkId`) REFERENCES `bookmarks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `speechPreparations_userId_updatedAt_idx` ON `speechPreparations` (`userId`,`updatedAt`);