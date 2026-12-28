/** Every size, count and time limit of the protocol. Relay and client read the same values. */
const KiB = 1024;
const MiB = 1024 * KiB;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const LIMITS = {
	textBytes: 16 * KiB,
	frameBytes: 400 * KiB,
	unauthFrameBytes: 4 * KiB,
	/** Per socket. Draining a full mailbox costs two frames per item, so clients stay well below this. */
	framesPerWindow: 600,
	rateWindowMs: 10 * SECOND,
	challengeTtlMs: 10 * SECOND,
	members: 32,

	inviteTtlMs: 15 * MINUTE,
	invitesPerGroup: 5,
	joinPending: 3,
	joinPerMinute: 5,
	/** How long the owner machine has to check the MAC of a join request. */
	joinCheckMs: 30 * SECOND,

	mailTtlMs: 7 * DAY,
	dedupTtlMs: 8 * DAY,
	mailboxItems: 500,
	senderPendingItems: 200,
	receiptBytes: 2 * KiB,
	receiptItems: 1000,

	fileBytes: 10 * MiB,
	chunkBytes: 256 * KiB,
	blobRecipientBytes: 50 * MiB,
	blobGroupBytes: 200 * MiB,
	blobUploadsPerSender: 3,
	blobOrphanMs: HOUR,
	inboxBytes: 200 * MiB,
	inboxSenderBytes: 100 * MiB,

	messageMaxAgeMs: 8 * DAY,
	messageFutureMs: 10 * MINUTE,

	askWaitMs: 5 * MINUTE,
	askPerPeerPerRun: 6,
	askPerRun: 12,
	askConfirmBytes: 4 * KiB,
	askFreshMs: 2 * MINUTE,
	autoAnswerPerPeer: 10,
	autoAnswerTotal: 30,
	autoAnswerWindowMs: 10 * MINUTE,

	/** Task delegation. */
	taskPerPeer: 3,
	taskPerRun: 3,
	taskRunMs: 30 * MINUTE,
	/** A task not acknowledged by an online machine within this time probably reached an older version. */
	taskReceiptWaitMs: 15 * SECOND,
	taskFiles: 5,
	taskChanged: 100,

	pingMs: 25 * SECOND,
	deadMs: 60 * SECOND,
	backoffMinMs: SECOND,
	backoffMaxMs: 30 * SECOND,

	/** Outbox records older than this that nobody sent are picked up by the active window. */
	outboxTakeoverMs: 10 * SECOND,
	keepRecordsMs: 8 * DAY,
} as const;

export const chunkCount = (size: number): number => Math.max(1, Math.ceil(size / LIMITS.chunkBytes));

/** Largest encrypted size of chunk `index` of a file of `size` bytes (secretbox adds 16 bytes). */
export const sealedChunkMax = (size: number, index: number): number =>
	Math.max(0, Math.min(LIMITS.chunkBytes, size - index * LIMITS.chunkBytes)) + 16;
