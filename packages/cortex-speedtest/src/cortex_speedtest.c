// SPDX-License-Identifier: GPL-2.0-only
/*
 * cortex_speedtest: the data path of the Cortex speed test, in the kernel.
 *
 * Userspace (the ucode client) finds a server, measures latency and opens
 * the TCP connections. It then hands each connected socket to this module,
 * which moves the bulk data without copying it to userspace:
 *
 *   down  the stream sends a request line (e.g. "DOWNLOAD 25000000\n") up
 *         to `depth` times and then discards everything that arrives with
 *         recvmsg(MSG_TRUNC); a new request goes out whenever fewer than
 *         one response is still owed.
 *   up    the stream sends a request line (e.g. "UPLOAD 25000000 0\n"),
 *         then `size` minus the line's length of payload from a few
 *         random pages (MSG_SPLICE_PAGES: no copy when the route can
 *         scatter-gather), ending in '\n', and again. Replies are
 *         discarded.
 *
 * Each stream runs in its own kthread. Byte counts and a monotonic
 * timestamp are read back for the live UI; the rate is computed by the
 * client. Stock firmware had a speed-test module too (its own TCP stack
 * in the driver RX hook, rate from the WAN MAC counters); this one keeps
 * the kernel TCP stack and only removes the copies and the userspace loop.
 *
 * Control: the misc device /dev/cortex-speedtest. One session (one open
 * file) at a time; CAP_NET_ADMIN is required to open it. ioctls, type
 * CST_IOC_TYPE (all payloads are text, so a script can drive them):
 *
 *   nr 1  write  "<fd> <down|up> <size> <depth> <request line>"
 *                add the caller's connected TCP socket <fd> as a stream
 *                (before start). The module holds its own reference, so
 *                the caller may close <fd> afterwards.
 *   nr 2  write  "<ms>"  start all streams; they stop by themselves after
 *                <ms> (capped by the max_ms parameter). If it fails, the
 *                sockets have not been touched and the session stays idle.
 *   nr 3  none   stop all streams (shuts their sockets down).
 *   nr 4  read   one line of JSON, padded with spaces to the read size:
 *                {"state", "ns", "bytes", "streams", "active", "errors",
 *                 "err", "per": [..], "dev", "dev_rx", "dev_tx"}
 *                ns: nanoseconds since start; dev*: the first stream's
 *                egress device and its counters since start (best effort).
 *
 * Closing the file stops and releases everything; the module cannot be
 * unloaded while a session is open (the file holds a module reference).
 */
#include <linux/module.h>
#include <linux/miscdevice.h>
#include <linux/fs.h>
#include <linux/file.h>
#include <linux/kthread.h>
#include <linux/net.h>
#include <linux/socket.h>
#include <linux/uio.h>
#include <linux/bvec.h>
#include <linux/ktime.h>
#include <linux/slab.h>
#include <linux/mutex.h>
#include <linux/atomic.h>
#include <linux/capability.h>
#include <linux/netdevice.h>
#include <linux/random.h>
#include <linux/sched.h>
#include <linux/ioctl.h>
#include <linux/uaccess.h>
#include <net/sock.h>
#include <net/dst.h>

#define CST_IOC_TYPE	0xCE
#define CST_NR_STREAM	1
#define CST_NR_START	2
#define CST_NR_STOP	3
#define CST_NR_STATS	4

#define CST_MAX_STREAMS	16
#define CST_REQ_MAX	63
#define CST_ARG_MAX	128
#define CST_STATS_MAX	2048
#define CST_UP_PAGES	16			/* 64 KiB of upload payload */
#define CST_TIMEO	(HZ / 5)		/* recv/send wait, so stop is seen */
#define CST_RECV_LEN	(1 << 20)

static unsigned int max_ms = 60000;
module_param(max_ms, uint, 0644);
MODULE_PARM_DESC(max_ms, "longest a session may run, in ms (default 60000)");

static int thread_nice = 10;
module_param(thread_nice, int, 0644);
MODULE_PARM_DESC(thread_nice, "nice value of the stream threads (default 10, like the userspace client)");

enum cst_kind { CST_DOWN, CST_UP };

enum cst_state { CST_IDLE, CST_RUNNING, CST_STOPPED };

struct cst_session;

struct cst_stream {
	struct cst_session *s;
	struct socket *sock;		/* holds a file reference (sockfd_lookup) */
	struct task_struct *task;
	enum cst_kind kind;
	u32 size;			/* bytes per request */
	u32 depth;			/* download requests kept in flight */
	char req[CST_REQ_MAX + 2];	/* request line incl. "\n" */
	u32 req_len;
	atomic64_t bytes;
	int err;			/* first error, negative errno */
	bool active;
	int idx;
};

struct cst_session {
	struct mutex lock;		/* ioctls */
	enum cst_state state;
	bool stopping;			/* stop() is shutting the sockets down */
	struct cst_stream *st[CST_MAX_STREAMS];
	int n;
	ktime_t t0, t1, deadline;	/* start, stop, self-stop time */
	struct page *pages[CST_UP_PAGES];
	struct net_device *dev;		/* egress of stream 0 (held) */
	u64 dev_rx0, dev_tx0;
	char devname[IFNAMSIZ];
};

static atomic_t cst_busy = ATOMIC_INIT(0);

/* ------------------------------------------------------------------ */

static bool cst_should_stop(struct cst_stream *t)
{
	return kthread_should_stop() || ktime_after(ktime_get(), t->s->deadline);
}

static int cst_send_kvec(struct socket *sock, const void *buf, size_t len)
{
	struct kvec v = { .iov_base = (void *)buf, .iov_len = len };
	struct msghdr msg = { .msg_flags = MSG_NOSIGNAL };

	return kernel_sendmsg(sock, &msg, &v, 1, len);
}

/* send a whole short line (the request); retries partial sends */
static int cst_send_line(struct cst_stream *t, bool count)
{
	u32 off = 0;

	while (off < t->req_len) {
		int r = cst_send_kvec(t->sock, t->req + off, t->req_len - off);

		if (r > 0) {
			off += r;
			if (count)	/* upload: the line is part of the request's bytes */
				atomic64_add(r, &t->bytes);
			continue;
		}
		if (r == -EAGAIN && !cst_should_stop(t))
			continue;
		return r ? r : -EPIPE;
	}

	return 0;
}

/* discard up to `len` received bytes; returns the count or -errno */
static int cst_discard(struct socket *sock, int len, int flags)
{
	struct msghdr msg = { };

	iov_iter_discard(&msg.msg_iter, ITER_DEST, len);

	return sock_recvmsg(sock, &msg, MSG_TRUNC | MSG_NOSIGNAL | flags);
}

static int cst_down(struct cst_stream *t)
{
	s64 owed = 0;
	u32 i;
	int r;

	for (i = 0; i < t->depth; i++) {
		r = cst_send_line(t, false);
		if (r)
			return r;
		owed += t->size;
	}

	while (!cst_should_stop(t)) {
		r = cst_discard(t->sock, CST_RECV_LEN, 0);

		if (r > 0) {
			atomic64_add(r, &t->bytes);
			owed -= r;

			/* keep `depth` responses owed, like the userspace client */
			while (owed < (s64)t->size * (t->depth - 1) + 1) {
				r = cst_send_line(t, false);
				if (r)
					return r;
				owed += t->size;
			}
		} else if (r == 0) {
			return -ECONNRESET;		/* peer closed */
		} else if (r != -EAGAIN && r != -EINTR && r != -ERESTARTSYS) {
			return r;
		}

		cond_resched();
	}

	return 0;
}

static int cst_up(struct cst_stream *t)
{
	struct cst_session *s = t->s;
	struct bio_vec bv[CST_UP_PAGES];
	u32 left = 0;
	int i, r;

	for (i = 0; i < CST_UP_PAGES; i++)
		bvec_set_page(&bv[i], s->pages[i], PAGE_SIZE, 0);

	while (!cst_should_stop(t)) {
		if (!left) {
			r = cst_send_line(t, true);
			if (r)
				return r;
			left = t->size - t->req_len;
		}

		if (left == 1) {
			r = cst_send_kvec(t->sock, "\n", 1);
		} else {
			struct msghdr msg = { .msg_flags = MSG_SPLICE_PAGES | MSG_NOSIGNAL };
			size_t len = min_t(size_t, left - 1, CST_UP_PAGES * PAGE_SIZE);

			iov_iter_bvec(&msg.msg_iter, ITER_SOURCE, bv, CST_UP_PAGES, len);
			r = sock_sendmsg(t->sock, &msg);
		}

		if (r > 0) {
			atomic64_add(r, &t->bytes);
			left -= r;
		} else if (r != -EAGAIN && r != -EINTR && r != -ERESTARTSYS) {
			return r ? r : -EPIPE;
		}

		/* drop the server's "OK <n> <ms>" replies */
		do {
			r = cst_discard(t->sock, CST_RECV_LEN, MSG_DONTWAIT);
		} while (r > 0);
		if (r == 0)
			return -ECONNRESET;

		cond_resched();
	}

	return 0;
}

static int cst_thread(void *arg)
{
	struct cst_stream *t = arg;
	int r;

	set_user_nice(current, clamp(thread_nice, -20, 19));

	r = t->kind == CST_DOWN ? cst_down(t) : cst_up(t);
	if (r && !READ_ONCE(t->s->stopping))
		t->err = r;
	WRITE_ONCE(t->active, false);

	/* wait for kthread_stop(), so the task_struct stays valid */
	while (!kthread_should_stop()) {
		set_current_state(TASK_INTERRUPTIBLE);
		if (!kthread_should_stop())
			schedule();
		__set_current_state(TASK_RUNNING);
	}

	return 0;
}

/* ------------------------------------------------------------------ */

static void cst_stop(struct cst_session *s)
{
	int i;

	if (s->state != CST_RUNNING)
		return;

	/* wake anything blocked in recv/send, then reap the threads */
	WRITE_ONCE(s->stopping, true);
	smp_mb();
	for (i = 0; i < s->n; i++)
		kernel_sock_shutdown(s->st[i]->sock, SHUT_RDWR);
	for (i = 0; i < s->n; i++) {
		if (s->st[i]->task) {
			kthread_stop(s->st[i]->task);
			s->st[i]->task = NULL;
		}
		s->st[i]->active = false;
	}
	s->t1 = ktime_get();
	s->state = CST_STOPPED;
}

static void cst_free(struct cst_session *s)
{
	int i;

	cst_stop(s);
	for (i = 0; i < s->n; i++) {
		sockfd_put(s->st[i]->sock);
		kfree(s->st[i]);
	}
	s->n = 0;
	for (i = 0; i < CST_UP_PAGES; i++)
		if (s->pages[i])
			put_page(s->pages[i]);	/* in-flight skbs hold their own refs */
	if (s->dev)
		dev_put(s->dev);
	kfree(s);
}

static void cst_set_timeo(struct socket *sock)
{
	struct sock *sk = sock->sk;

	lock_sock(sk);
	WRITE_ONCE(sk->sk_rcvtimeo, CST_TIMEO);
	WRITE_ONCE(sk->sk_sndtimeo, CST_TIMEO);
	release_sock(sk);
}

static int cst_add(struct cst_session *s, char *arg)
{
	struct cst_stream *t;
	struct socket *sock;
	char kind[8];
	int fd, n = 0, err, i;
	u32 size, depth;
	char *req;

	if (s->state != CST_IDLE)
		return -EBUSY;
	if (s->n >= CST_MAX_STREAMS)
		return -ENOSPC;
	if (sscanf(arg, "%d %7s %u %u %n", &fd, kind, &size, &depth, &n) != 4 || !n)
		return -EINVAL;

	req = arg + n;
	req[strcspn(req, "\n")] = 0;
	if (!*req || strlen(req) > CST_REQ_MAX)
		return -EINVAL;
	for (i = 0; req[i]; i++)
		if (req[i] < 0x20 || req[i] > 0x7e)
			return -EINVAL;
	if (size < 64 || size > (1U << 30) || strlen(req) + 2 > size)
		return -EINVAL;
	if (strcmp(kind, "down") && strcmp(kind, "up"))
		return -EINVAL;
	if (!strcmp(kind, "down") ? (depth < 1 || depth > 4) : depth != 1)
		return -EINVAL;

	sock = sockfd_lookup(fd, &err);
	if (!sock)
		return err;

	err = -EPROTONOSUPPORT;
	if (sock->type != SOCK_STREAM || !sock->sk || sock->sk->sk_protocol != IPPROTO_TCP ||
	    (sock->sk->sk_family != AF_INET && sock->sk->sk_family != AF_INET6))
		goto put;
	err = -ENOTCONN;
	if (READ_ONCE(sock->sk->sk_state) != TCP_ESTABLISHED)
		goto put;
	err = -EEXIST;
	for (i = 0; i < s->n; i++)
		if (s->st[i]->sock == sock)
			goto put;

	err = -ENOMEM;
	t = kzalloc(sizeof(*t), GFP_KERNEL);
	if (!t)
		goto put;

	t->s = s;
	t->sock = sock;
	t->kind = !strcmp(kind, "down") ? CST_DOWN : CST_UP;
	t->size = size;
	t->depth = depth;
	t->req_len = scnprintf(t->req, sizeof(t->req), "%s\n", req);
	t->idx = s->n;
	atomic64_set(&t->bytes, 0);
	s->st[s->n++] = t;

	return t->idx;

put:
	sockfd_put(sock);
	return err;
}

static void cst_dev_counters(struct net_device *dev, u64 *rx, u64 *tx)
{
	struct rtnl_link_stats64 st;

	dev_get_stats(dev, &st);
	*rx = st.rx_bytes;
	*tx = st.tx_bytes;
}

static int cst_start(struct cst_session *s, const char *arg)
{
	struct dst_entry *dst;
	unsigned int ms;
	bool up = false;
	int i;

	if (s->state != CST_IDLE)
		return -EBUSY;
	if (!s->n)
		return -ENOENT;
	if (kstrtouint(arg, 10, &ms) || !ms)
		return -EINVAL;
	ms = min(ms, max_ms);

	for (i = 0; i < s->n; i++)
		up |= s->st[i]->kind == CST_UP;

	/*
	 * Everything that can fail comes first, before the sockets are
	 * touched: a failed START leaves them as they were handed over (no
	 * shutdown, no timeouts) and the session idle, so the client can
	 * close it and run its userspace loop on the same connections.
	 */
	if (up) {
		for (i = 0; i < CST_UP_PAGES; i++) {
			if (s->pages[i])	/* kept from an earlier failed START */
				continue;
			s->pages[i] = alloc_page(GFP_KERNEL);
			if (!s->pages[i])
				return -ENOMEM;
			get_random_bytes(page_address(s->pages[i]), PAGE_SIZE);
		}
	}

	/* created, not woken: kthread_stop() on them never runs cst_thread */
	for (i = 0; i < s->n; i++) {
		struct cst_stream *t = s->st[i];
		struct task_struct *k;

		k = kthread_create(cst_thread, t, "cst/%d-%s", i, t->kind == CST_DOWN ? "down" : "up");
		if (IS_ERR(k)) {
			while (--i >= 0) {
				kthread_stop(s->st[i]->task);
				s->st[i]->task = NULL;
			}
			return PTR_ERR(k);
		}
		t->task = k;
	}

	/* optional NIC view: the route's egress device and its counters */
	dst = sk_dst_get(s->st[0]->sock->sk);
	if (dst) {
		if (dst_dev(dst) && !s->dev) {
			s->dev = dst_dev(dst);
			dev_hold(s->dev);
			strscpy(s->devname, s->dev->name, sizeof(s->devname));
			cst_dev_counters(s->dev, &s->dev_rx0, &s->dev_tx0);
		}
		dst_release(dst);
	}

	for (i = 0; i < s->n; i++)
		cst_set_timeo(s->st[i]->sock);

	s->t0 = ktime_get();
	s->deadline = ktime_add_ms(s->t0, ms);
	s->state = CST_RUNNING;

	for (i = 0; i < s->n; i++) {
		s->st[i]->active = true;
		wake_up_process(s->st[i]->task);
	}

	return 0;
}

static const char *const cst_state_name[] = {
	[CST_IDLE] = "idle", [CST_RUNNING] = "running", [CST_STOPPED] = "stopped",
};

static int cst_stats(struct cst_session *s, char *buf, size_t size)
{
	u64 total = 0, rx = 0, tx = 0;
	int i, len, active = 0, errors = 0, err = 0;
	s64 ns = 0;
	const char *state = cst_state_name[s->state];

	for (i = 0; i < s->n; i++) {
		if (READ_ONCE(s->st[i]->active))
			active++;
		if (s->st[i]->err) {
			errors++;
			if (!err)
				err = s->st[i]->err;
		}
	}
	if (s->state == CST_RUNNING) {
		ns = ktime_to_ns(ktime_sub(ktime_get(), s->t0));
		if (!active)
			state = "done";
	} else if (s->state == CST_STOPPED) {
		ns = ktime_to_ns(ktime_sub(s->t1, s->t0));
	}

	if (s->dev) {
		cst_dev_counters(s->dev, &rx, &tx);
		rx -= s->dev_rx0;
		tx -= s->dev_tx0;
	}

	len = scnprintf(buf, size, "{\"state\":\"%s\",\"ns\":%lld,\"streams\":%d,\"active\":%d,\"errors\":%d,\"err\":%d,\"per\":[",
			state, ns, s->n, active, errors, err);
	for (i = 0; i < s->n; i++) {
		u64 b = atomic64_read(&s->st[i]->bytes);

		total += b;
		len += scnprintf(buf + len, size - len, "%s%llu", i ? "," : "", b);
	}
	len += scnprintf(buf + len, size - len, "],\"bytes\":%llu,\"dev\":\"%s\",\"dev_rx\":%llu,\"dev_tx\":%llu}\n",
			 total, s->devname, rx, tx);

	return len;
}

/* ------------------------------------------------------------------ */

static int cst_open(struct inode *inode, struct file *file)
{
	struct cst_session *s;

	if (!capable(CAP_NET_ADMIN))
		return -EPERM;
	if (atomic_cmpxchg(&cst_busy, 0, 1))
		return -EBUSY;

	s = kzalloc(sizeof(*s), GFP_KERNEL);
	if (!s) {
		atomic_set(&cst_busy, 0);
		return -ENOMEM;
	}
	mutex_init(&s->lock);
	file->private_data = s;

	return nonseekable_open(inode, file);
}

static int cst_release(struct inode *inode, struct file *file)
{
	struct cst_session *s = file->private_data;

	mutex_lock(&s->lock);
	cst_stop(s);
	mutex_unlock(&s->lock);
	cst_free(s);
	atomic_set(&cst_busy, 0);

	return 0;
}

static long cst_ioctl(struct file *file, unsigned int cmd, unsigned long uarg)
{
	struct cst_session *s = file->private_data;
	void __user *up = (void __user *)uarg;
	unsigned int size = _IOC_SIZE(cmd);
	char *buf = NULL;
	long r;

	if (_IOC_TYPE(cmd) != CST_IOC_TYPE)
		return -ENOTTY;
	if (!capable(CAP_NET_ADMIN))
		return -EPERM;

	switch (_IOC_NR(cmd)) {
	case CST_NR_STREAM:
	case CST_NR_START:
		if (_IOC_DIR(cmd) != _IOC_WRITE || !size || size > CST_ARG_MAX)
			return -EINVAL;
		buf = memdup_user_nul(up, size);
		if (IS_ERR(buf))
			return PTR_ERR(buf);
		break;
	case CST_NR_STOP:
		if (_IOC_DIR(cmd) != _IOC_NONE)
			return -EINVAL;
		break;
	case CST_NR_STATS:
		if (_IOC_DIR(cmd) != _IOC_READ || size < 64 || size > CST_STATS_MAX)
			return -EINVAL;
		buf = kmalloc(size + 1, GFP_KERNEL);
		if (!buf)
			return -ENOMEM;
		break;
	default:
		return -ENOTTY;
	}

	mutex_lock(&s->lock);
	switch (_IOC_NR(cmd)) {
	case CST_NR_STREAM:
		r = cst_add(s, buf);
		break;
	case CST_NR_START:
		r = cst_start(s, buf);
		break;
	case CST_NR_STOP:
		cst_stop(s);
		r = 0;
		break;
	default: {
		int len = cst_stats(s, buf, size + 1);

		/* pad with spaces: the reader gets exactly `size` bytes */
		if (len >= size) {
			r = -EOVERFLOW;
			break;
		}
		memset(buf + len, ' ', size - len);
		r = copy_to_user(up, buf, size) ? -EFAULT : 0;
		break;
	}
	}
	mutex_unlock(&s->lock);

	kfree(buf);
	return r;
}

static const struct file_operations cst_fops = {
	.owner = THIS_MODULE,
	.open = cst_open,
	.release = cst_release,
	.unlocked_ioctl = cst_ioctl,
};

static struct miscdevice cst_misc = {
	.minor = MISC_DYNAMIC_MINOR,
	.name = "cortex-speedtest",
	.fops = &cst_fops,
	.mode = 0600,
};

module_misc_device(cst_misc);

MODULE_DESCRIPTION("In-kernel data path for the Cortex speed test");
MODULE_AUTHOR("Ankur Pandey <ankurpandeyvns@gmail.com>");
MODULE_LICENSE("GPL");
