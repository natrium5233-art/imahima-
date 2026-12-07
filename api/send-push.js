const webpush = require('web-push');
const { createClient } = require('@supabase/supabase-js');

webpush.setVapidDetails(
  process.env.VAPID_SUBJECT || 'mailto:test@example.com',
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY
);

const supabase = createClient(
  'https://loazglzvodwnkvwiyebj.supabase.co',
  'sb_publishable_w-_nCX5RTcnV3DHAMJD0rg_7cXSt9uN'
);

const FREE_COOLDOWN_MS = 30 * 60 * 1000; // ヒマ通知の連打防止（30分）

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { type, room_id, from, to, message, emoji, memo, groupName, members } = req.body || {};
    if (!type || !room_id || !from) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    let query = supabase
      .from('push_subscriptions')
      .select('*')
      .eq('room_id', room_id)
    
    if (type === 'totsu') {
      if (!to) return res.status(400).json({ error: 'Missing target' });
      query = query.eq('user_name', to).eq('notify_totsu', true);
      payload = {
        title: `${emoji || '⚡'} ${from} から凸られました！`,
        body: message || 'ヒマだろ？出てこい！',
        url: roomUrl
      };
    } else if (type === 'free') {
      // サーバー側でも「現在ヒマか」「30分以内に送っていないか」を確認
      const { data: member } = await supabase
        .from('members')
        .select('status, last_free_notified_at')
        .eq('room_id', room_id)
        .eq('name', from)
        .single();

      if (!member || member.status !== 'free') {
        return res.status(200).json({ skipped: 'not_free' });
      }
      if (member.last_free_notified_at) {
        const diff = Date.now() - new Date(member.last_free_notified_at).getTime();
        if (diff < FREE_COOLDOWN_MS) {
          return res.status(200).json({ skipped: 'cooldown' });
        }
      }

      await supabase
        .from('members')
        .update({ last_free_notified_at: new Date().toISOString() })
        .eq('room_id', room_id)
        .eq('name', from);

      query = query.neq('user_name', from).eq('notify_free', true);
      payload = {
        title: `🟢 ${from} がヒマになりました！`,
        body: memo ? `💬 ${memo}` : '今ヒマ？ボードをチェックしてみよう',
        url: roomUrl
      };
    } else if (type === 'message') {
      if (!Array.isArray(members) || members.length === 0) {
        return res.status(200).json({ skipped: 'no_members' });
      }
      query = query.in('user_name', members).neq('user_name', from).eq('notify_message', true);
      payload = {
        title: `💬 ${groupName || 'グループ'}（${from}）`,
        body: message || '新しいメッセージがあります',
        url: roomUrl
      };
    } else {
      return res.status(400).json({ error: 'Invalid type' });
    }
    
    const { data: subs, error } = await query;
    if (error) throw error;

    // 閉じている端末（is_activeがfalse）または、1分以上反応がない端末にだけ送る
    const ACTIVE_TIMEOUT_MS = 60 * 1000;
    const targetSubs = (subs || []).filter((sub) => {
      if (!sub.is_active) return true;
      const lastUpdate = new Date(sub.updated_at || 0).getTime();
      return Date.now() - lastUpdate > ACTIVE_TIMEOUT_MS;
    });

    if (targetSubs.length === 0) {
      return res.status(200).json({ sent: 0 });
    }

    const results = await Promise.allSettled(
      targetSubs.map(async (sub) => {
        try {
          await webpush.sendNotification(sub.subscription, JSON.stringify(payload));
        } catch (err) {
          // 期限切れ・無効な購読情報を自動掃除
          if (err.statusCode === 404 || err.statusCode === 410) {
            await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
          }
          throw err;
        }
      })
    );

    const sent = results.filter((r) => r.status === 'fulfilled').length;
    return res.status(200).json({ sent });
  } catch (err) {
    console.error('Push error:', err);
    return res.status(500).json({ error: err.message });
  }
};
