//! Authenticated phone-only QUIC transport. Discovery provides an address, never a grant.
use anyhow::{Result, ensure};
pub use iroh;
use iroh::{
    Endpoint, EndpointAddr, RelayMode, SecretKey,
    endpoint::{Connection, presets},
};
use std::{net::SocketAddr, time::Duration};
use tokio::time::timeout;
pub const ALPN: &[u8] = b"open-harness/phone/1";
pub const REQUEST_LIMIT: usize = 128 * 1024;
pub const RESPONSE_LIMIT: usize = 5 * 1024 * 1024;

pub fn private(addr: SocketAddr) -> bool {
    addr.port() != 0
        && match addr.ip() {
            std::net::IpAddr::V4(ip) => ip.is_private() || ip.is_link_local(),
            std::net::IpAddr::V6(ip) => ip.is_unique_local() || ip.is_unicast_link_local(),
        }
}
pub async fn bind(seed: &[u8; 32], server: bool, relay: bool) -> Result<Endpoint> {
    let mut builder = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::from_bytes(seed))
        .clear_address_lookup()
        .relay_mode(if relay {
            RelayMode::Default
        } else {
            RelayMode::Disabled
        });
    if server {
        builder = builder.alpns(vec![ALPN.to_vec()]);
    }
    Ok(builder.bind().await?)
}

// Compare the channel binding on the two displays, never send this value over the wire.
// A new handshake gets a different number, even between the same two device identities.
pub fn comparison(c: &Connection) -> Result<String> {
    let mut bytes = [0; 8];
    c.export_keying_material(&mut bytes, b"EXPORTER-Open-Harness-phone-pair-v1", ALPN)
        .map_err(|_| anyhow::anyhow!("Could not verify the pairing connection."))?;
    let n = u64::from_be_bytes(bytes) % 100_000_000;
    Ok(format!("{:04} {:04}", n / 10000, n % 10000))
}
pub struct Client {
    endpoint: Endpoint,
    address: EndpointAddr,
    connection: Option<Connection>,
}
impl Client {
    pub async fn new(seed: &[u8; 32], address: &str) -> Result<Self> {
        Self::connect_via(seed, address, None).await
    }
    // Only the native iPhone diagnostic supplies a loopback bridge. The peer,
    // relay allowlist, TLS verification and device key stay identical.
    pub async fn connect_via(
        seed: &[u8; 32],
        address: &str,
        cellular: Option<(u16, &str)>,
    ) -> Result<Self> {
        let mut fields = address.split('|');
        ensure!(fields.next() == Some("nearby"), "Unsupported phone address");
        let id = fields.next().unwrap_or_default().parse()?;
        let ip: SocketAddr = fields.next().unwrap_or_default().parse()?;
        ensure!(private(ip), "Expected a local network address");
        let relay = fields
            .next()
            .map(str::parse::<iroh::RelayUrl>)
            .transpose()?;
        ensure!(fields.next().is_none(), "Invalid phone address");
        let mut address = EndpointAddr::new(id);
        if let Some(url) = &relay {
            ensure!(
                RelayMode::Default.relay_map().contains(url),
                "Unexpected relay"
            );
            address = address.with_relay_url(url.clone());
        }
        let endpoint = if let Some((port, nonce)) = cellular {
            ensure!(
                port != 0 && nonce.len() == 32 && nonce.bytes().all(|b| b.is_ascii_hexdigit()),
                "Invalid cellular test"
            );
            let url = relay
                .ok_or_else(|| anyhow::anyhow!("Enable the relay before testing cellular."))?;
            Endpoint::builder(presets::Minimal)
                .secret_key(SecretKey::from_bytes(seed))
                .clear_address_lookup()
                .clear_ip_transports()
                .relay_mode(RelayMode::custom([url]))
                .proxy_url(format!("http://{nonce}@127.0.0.1:{port}").parse()?)
                .bind()
                .await?
        } else {
            address = address.with_ip_addr(ip);
            bind(seed, false, relay.is_some()).await?
        };
        Ok(Self {
            endpoint,
            address,
            connection: None,
        })
    }
    pub async fn call(&mut self, request: &[u8]) -> Result<Vec<u8>> {
        ensure!(request.len() <= REQUEST_LIMIT, "Request too large");
        let attempt = timeout(Duration::from_secs(9), self.exchange(request)).await;
        if !matches!(attempt, Ok(Ok(_))) {
            self.connection = None
        }
        attempt?
    }
    async fn exchange(&mut self, request: &[u8]) -> Result<Vec<u8>> {
        if self
            .connection
            .as_ref()
            .is_none_or(|c| c.close_reason().is_some())
        {
            self.connection = Some(self.endpoint.connect(self.address.clone(), ALPN).await?);
        }
        let c = self.connection.as_ref().unwrap();
        let (mut tx, mut rx) = c.open_bi().await?;
        tx.write_all(request).await?;
        tx.finish()?;
        let bytes = rx.read_to_end(RESPONSE_LIMIT).await?;
        let mut data: serde_json::Value = serde_json::from_slice(&bytes)?;
        ensure!(data.is_object(), "Malformed phone response");
        if data["value"]["state"] == "paired" {
            let route = if self.address.ip_addrs().next().is_none() {
                "cellular"
            } else if let Some(path) = c.paths().into_iter().find(|p| p.is_selected()) {
                if path.is_relay() { "relay" } else { "direct" }
            } else {
                "private"
            };
            data["route"] = route.into();
        }
        if data["value"]["state"] == "pending" {
            data["comparison"] = comparison(c)?.into();
        }
        Ok(serde_json::to_vec(&data)?)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn cellular_test_requires_a_builtin_relay_and_local_adapter() -> Result<()> {
        let seed = [3; 32];
        let id = SecretKey::from_bytes(&[1; 32]).public();
        let address = format!("nearby|{id}|192.168.1.2:1234");
        let nonce = "0123456789abcdef0123456789abcdef";
        let adapter = Some((1234, nonce));
        assert!(Client::connect_via(&seed, &address, adapter).await.is_err());
        let unexpected = format!("{address}|https://example.org/");
        assert!(Client::new(&seed, &unexpected).await.is_err());
        assert!(
            Client::connect_via(&seed, &unexpected, adapter)
                .await
                .is_err()
        );
        let relay = iroh::defaults::prod::NA_WEST_RELAY_HOSTNAME;
        let allowed = format!("{address}|https://{relay}/");
        assert!(
            Client::connect_via(&seed, &allowed, Some((0, "oops")))
                .await
                .is_err()
        );
        assert!(
            Client::connect_via(&seed, &allowed, Some((1234, "other@host")))
                .await
                .is_err()
        );
        // Use only a local, inert adapter. There must be no direct socket or fallback address.
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let test = Client::connect_via(
            &seed,
            &allowed,
            Some((listener.local_addr()?.port(), nonce)),
        )
        .await?;
        assert!(test.endpoint.bound_sockets().is_empty());
        assert!(test.address.ip_addrs().next().is_none());
        assert_eq!(test.address.relay_urls().count(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn protected_channel_binds_devices_without_a_relay() -> Result<()> {
        let server = bind(&[1; 32], true, false).await?;
        assert!(server.addr().relay_urls().next().is_none());
        let client = bind(&[2; 32], false, false).await?;
        let port = server
            .bound_sockets()
            .into_iter()
            .find(|s| s.is_ipv4())
            .unwrap()
            .port();
        let address = EndpointAddr::new(server.id()).with_ip_addr(([127, 0, 0, 1], port).into());
        let mut codes = Vec::new();
        for _ in 0..2 {
            let (a, b) = timeout(Duration::from_secs(6), async {
                tokio::join!(client.connect(address.clone(), ALPN), async {
                    server.accept().await.unwrap().await
                })
            })
            .await?;
            let (a, b) = (a?, b?);
            assert_eq!(b.remote_id(), client.id());
            assert_eq!(a.remote_id(), server.id());
            assert_eq!(comparison(&a)?, comparison(&b)?);
            codes.push(comparison(&a)?);
            a.close(0u32.into(), b"done");
            b.close(0u32.into(), b"done");
        }
        assert_ne!(codes[0], codes[1]);
        assert!(
            Client::new(&[3; 32], &format!("nearby|{}|8.8.8.8:4321", server.id()))
                .await
                .is_err()
        );
        Ok(())
    }
}
