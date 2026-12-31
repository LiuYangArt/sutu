// Opaque source metadata only. Never execute profile curves or claim a display conversion.
use crate::{CoreError, ProjectDataCore, ProjectMetadataCore};
pub const LIMIT: usize = 1024 * 1024;

fn invalid() -> CoreError {
    CoreError::invalid_file("Invalid or oversized RGB ICC profile")
}
fn number(data: &[u8]) -> Result<usize, CoreError> {
    Ok(u32::from_be_bytes(
        data.get(..4)
            .ok_or_else(invalid)?
            .try_into()
            .map_err(|_| invalid())?,
    ) as usize)
}
fn validate(data: &[u8]) -> Result<(), CoreError> {
    if !(132..=LIMIT).contains(&data.len())
        || number(data)? != data.len()
        || &data[36..40] != b"acsp"
        || &data[16..20] != b"RGB "
    {
        return Err(invalid());
    }
    let count = number(&data[128..])?;
    if count == 0 || count > (data.len() - 132) / 12 {
        return Err(invalid());
    }
    let end = 132 + count * 12;
    for tag in data[132..end].chunks_exact(12) {
        // Some encoders pack adjacent text tags without padding. Only retain opaque, bounded data.
        let offset = number(&tag[4..])?;
        let len = number(&tag[8..])?;
        if offset < end || offset > data.len() || len < 8 || len > data.len() - offset {
            return Err(invalid());
        }
    }
    Ok(())
}
pub fn metadata(bytes: &[u8]) -> Result<ProjectMetadataCore, CoreError> {
    validate(bytes)?;
    Ok(ProjectMetadataCore {
        document_kind: None,
        source_icc_hex: Some(hex::encode(bytes)),
    })
}
pub fn profile(project: &ProjectDataCore) -> Result<Option<Vec<u8>>, CoreError> {
    let Some(text) = project
        .metadata
        .as_ref()
        .and_then(|m| m.source_icc_hex.as_deref())
    else {
        return Ok(None);
    };
    if text.len() > LIMIT * 2 {
        return Err(invalid());
    }
    let data = hex::decode(text).map_err(|_| invalid())?;
    validate(&data)?;
    Ok(Some(data))
}

fn take<'a>(rest: &mut &'a [u8], len: usize) -> Result<&'a [u8], CoreError> {
    if rest.len() < len {
        return Err(invalid());
    }
    let (part, next) = rest.split_at(len);
    *rest = next;
    Ok(part)
}
pub fn psd(bytes: &[u8]) -> Result<Option<ProjectMetadataCore>, CoreError> {
    let mut rest = bytes.get(26..).ok_or_else(invalid)?;
    let colors = number(take(&mut rest, 4)?)?;
    take(&mut rest, colors)?;
    let length = number(take(&mut rest, 4)?)?;
    let mut resources = take(&mut rest, length)?;
    let mut result = None;
    while !resources.is_empty() {
        let signature = take(&mut resources, 4)?;
        let id = take(&mut resources, 2)?;
        let name = take(&mut resources, 1)?[0] as usize;
        take(&mut resources, name + usize::from(name.is_multiple_of(2)))?;
        let len = number(take(&mut resources, 4)?)?;
        let payload = take(&mut resources, len)?;
        take(&mut resources, len % 2)?;
        if signature == b"8BIM" && id == 1039u16.to_be_bytes() {
            if result.is_some() {
                return Err(invalid());
            }
            if bytes[22..26] != [0, 8, 0, 3] {
                return Err(CoreError::unsupported_feature(
                    "Tagged PSD requires 8-bit RGB",
                ));
            }
            result = Some(metadata(payload)?);
        }
    }
    Ok(result)
}
