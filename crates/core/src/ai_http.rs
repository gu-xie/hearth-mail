//! HTTP client policy for requests to configured AI endpoints.

use reqwest::{redirect, Client, ClientBuilder, StatusCode};

pub fn build_client(builder: ClientBuilder) -> Result<Client, reqwest::Error> {
    builder.redirect(redirect::Policy::none()).build()
}

pub fn redirect_error(status: StatusCode) -> Option<String> {
    status.is_redirection().then(|| {
        format!("HTTP {} redirect was not followed", status.as_u16())
    })
}
